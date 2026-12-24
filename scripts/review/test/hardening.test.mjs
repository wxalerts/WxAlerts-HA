import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildManifest } from '../manifest.mjs';
import { buildUnits } from '../units.mjs';
import { validateOutput } from '../validate.mjs';
import { claudeAdapter, codexAdapter, ProviderError } from '../providers.mjs';
import { runProvider } from '../run-provider.mjs';
import { runGate } from '../run-gate.mjs';
import { LIMITS } from '../prompt.mjs';
import { DEFAULTS } from '../config.mjs';
import { midPr as midPrFor, makePr, binaryFile, modifiedFile, fakeForgejo, mockModel, SHA } from './fixtures/synth.mjs';

const rules = { text: 'r', digest: 'r1' };
const quiet = () => {};
const bots = { claude: 'claude-reviewer', codex: 'codex-reviewer' };

test('a source file containing a NUL byte is never skipped: it becomes a failed unit', async () => {
  const pr = makePr([binaryFile('src/data.js')]);
  const st = { ...pr, blobs: { [`src/data.js@${SHA.head}`]: Buffer.from('let a = 1;\0let b = 2;\n') } };
  const m = await buildManifest({ client: fakeForgejo(st), pr: pr.pr });
  const f = m.files[0];
  assert.equal(f.skip, null);
  assert.match(f.error, /NUL bytes/);
  const u = buildUnits(m).find((x) => x.path === 'src/data.js');
  assert.ok(u.failed && !u.skip);
});

test('a binary extension is still skipped by extension', async () => {
  const pr = makePr([binaryFile('img/a.png')]);
  const m = await buildManifest({ client: fakeForgejo(pr), pr: pr.pr });
  assert.equal(m.files[0].skip, 'binary asset');
});

test('one over-length field is cut and the high finding survives', () => {
  const pr = makePr([modifiedFile('a.js', { added: ['x'] })]);
  const real = buildUnits(manifestFor(pr));
  const out = validateOutput({
    summary: 's'.repeat(LIMITS.summary + 500),
    findings: [{ path: 'a.js', line: 11, side: 'new', severity: 'high', title: 't', body: 'b'.repeat(LIMITS.body + 1000) }],
    notes: [{ unit: 'U1', note: 'n'.repeat(LIMITS.note + 50) }], resolved: [],
  }, { shardUnits: real });
  assert.equal(out.ok, true);
  assert.equal(out.findings[0].severity, 'high');
  assert.equal(out.findings[0].body.length, LIMITS.body);
});

test('too many findings drop the lowest severities, never a high', () => {
  const pr = makePr([modifiedFile('a.js', { added: ['x'] })]);
  const real = buildUnits(manifestFor(pr));
  const lows = Array.from({ length: LIMITS.findings }, () => ({ path: 'a.js', line: 11, side: 'new', severity: 'low', title: 'l', body: 'b' }));
  const high = { path: 'a.js', line: 11, side: 'new', severity: 'high', title: 'h', body: 'b' };
  const out = validateOutput({ summary: 's', findings: [...lows, high], notes: [{ unit: 'U1', note: 'n' }], resolved: [] }, { shardUnits: real });
  assert.equal(out.ok, true);
  assert.equal(out.findings.length, LIMITS.findings);
  assert.ok(out.findings.some((f) => f.severity === 'high'));
});

function manifestFor(pr) {
  return { repo: 'o/r', pr: 7, base: SHA.base, mergeBase: SHA.base, head: SHA.head, files: pr.files.map((f) => ({ path: f.filename, oldPath: f.filename, status: 'modified', skip: null, error: null, additions: 1, deletions: 1, hunks: parseHunks(pr) })), problems: [] };
}
import { parseDiff } from '../diff.mjs';
const parseHunks = (pr) => [...parseDiff(pr.diff).values()][0].hunks;

test('a failed head re-check after the model calls fails closed when a high was found', async () => {
  const st = makePr([modifiedFile('a.js', { added: ['HIGH_DEFECT x'] })]);
  const base = fakeForgejo(st, { actor: bots.claude });
  let armed = false;
  const client = { ...base, json: async (p) => { if (armed && p === `/pulls/${st.pr.number}`) throw new Error('forge down'); return base.json(p); } };
  const model = async (a) => { armed = true; return mockModel()(a); };
  const r = await runProvider({ client, adapter: model, provider: 'claude', model: 'm', bot: bots.claude, gateBot: bots.claude, prNumber: st.pr.number, settings: DEFAULTS, rules, log: quiet });
  assert.equal(r.outcome, 'unposted-high');
  assert.equal(st.reviews.length, 0);
  const g = await runGate({ client: fakeForgejo(st, { actor: bots.claude }), prNumber: st.pr.number, bots, gateBot: bots.claude, outcomes: { claude: r.outcome, codex: 'unavailable' }, settings: DEFAULTS, rules, log: quiet });
  assert.equal(g.pass, false);
});

test('codex login failure is detected only from the CLI error line, not echoed text', async () => {
  const run = (stderr) => codexAdapter({ model: '', timeoutMs: 1000, exec: async () => { throw Object.assign(new Error('x'), { code: 1, stderr }); } })({ system: 's', user: 'u' }).catch((e) => e);
  const echoed = await run('user text: this PR says Unauthorized and not logged in\nUnauthorized access is mentioned here\n' + 'filler\n'.repeat(500) + 'error: stream disconnected');
  assert.ok(echoed instanceof ProviderError);
  assert.equal(echoed.unavailable, false);
  assert.equal(echoed.transient, true);
  const real = await run('prompt echo\nERROR: Not logged in. Run codex login');
  assert.equal(real.unavailable, true);
});

test('claude call uses auto tool choice and 32000 tokens; a response without the tool fails that call only', async () => {
  let sent;
  const fetchImpl = async (url, init) => { sent = JSON.parse(init.body); return { ok: true, status: 200, json: async () => ({ stop_reason: 'max_tokens', content: [{ type: 'thinking' }] }) }; };
  const traces = [];
  const err = await claudeAdapter({ apiKey: 'k', model: 'm', timeoutMs: 1000, fetchImpl, trace: (t) => traces.push(t) })({ system: 's', user: 'u' }).catch((e) => e);
  assert.ok(sent.max_tokens >= 32000);
  assert.deepEqual(sent.tool_choice, { type: 'auto' });
  assert.ok(err instanceof ProviderError);
  assert.equal(err.unavailable, false);
  assert.match(err.message, /max_tokens/);
  assert.equal(traces[0].stop_reason, 'max_tokens');
});

test('one shard hitting max_tokens leaves only its units uncovered; the other shards still run', async () => {
  const st = midPrFor();
  let n = 0;
  const model = mockModel({ fail: (user) => (user.includes('zz/payments') && ++n ? new ProviderError('no submit_review call (stop_reason max_tokens)') : null) });
  const small = { ...DEFAULTS, shardBudgetTokens: 20_000, maxRetries: 0 };
  const r = await runProvider({ client: fakeForgejo(st, { actor: bots.claude }), adapter: model, provider: 'claude', model: 'm', bot: bots.claude, gateBot: bots.claude, prNumber: st.pr.number, settings: small, rules, log: quiet });
  assert.equal(r.outcome, 'reviewed');
  assert.ok(r.counts.failed >= 1 && r.counts.ok >= 1);
  assert.ok(model.calls.length > 1);
});

test('the override label and a maintainer override never clear a split verdict', async () => {
  const { decide } = await import('../gate.mjs');
  const { checkPolicy } = await import('../policy.mjs');
  const { bigPr } = await import('./fixtures/synth.mjs');
  const st = bigPr();
  st.pr.labels = [{ name: 'review-override' }];
  const r = await runProvider({ client: fakeForgejo(st, { actor: bots.claude }), adapter: mockModel(), provider: 'claude', model: 'm', bot: bots.claude, gateBot: bots.claude, prNumber: st.pr.number, settings: DEFAULTS, rules, log: quiet });
  assert.equal(r.outcome, 'policy');
  st.comments.push({ id: 900, user: { login: 'cchance' }, body: `/review-override ${SHA.head} expires 2099-01-01T00:00Z reason: because I said so`, created_at: new Date().toISOString() });
  const g = await runGate({ client: fakeForgejo(st, { actor: bots.claude }), prNumber: st.pr.number, bots, gateBot: bots.claude, outcomes: { claude: 'policy', codex: 'policy' }, settings: DEFAULTS, rules, log: quiet });
  assert.equal(g.verdict, 'split');
  assert.equal(g.pass, false);
  const m = manifestFor(makePr([modifiedFile('a.js')]));
  const d = decide({ manifest: m, units: buildUnits(m), blocks: {}, policy: { size: { over: true, chars: 300000, limit: 250000 }, files: { blocking: [], limits: { justify: 800 } } }, override: { by: 'cchance', sha: SHA.head, expires: 'x', reason: 'outage outage' } });
  assert.equal(d.verdict, 'split');
  assert.equal(d.pass, false);
});

test('a high on a file that left the PR is resolved, so a revert can clear the gate', async () => {
  const { reconcileLedger, fileDigests } = await import('../ledger.mjs');
  const pr = makePr([modifiedFile('a.js'), modifiedFile('b.js')]);
  const units = buildUnits(manifestFor(pr));
  const d1 = fileDigests(units);
  const high = { path: 'b.js', line: 11, side: 'new', title: 'Breaks auth', body: 'b', verified: true, provider: 'claude' };
  const first = reconcileLedger({ highs: [high], head: SHA.head, digests: d1 });
  assert.equal(first.open.length, 1);
  const d2 = new Map(d1); d2.delete('b.js');
  const gone = reconcileLedger({ prior: first.entries, highs: [], head: SHA.head2, digests: d2 });
  assert.equal(gone.open.length, 0);
  assert.equal(gone.entries[0].disposition.kind, 'left-diff');
  const still = reconcileLedger({ prior: first.entries, highs: [high], head: SHA.head2, digests: d2 });
  assert.equal(still.open.length, 1, 'a high re-reported at this head stays open');
});

test('the resolve instruction sits outside the untrusted block', async () => {
  const { shardPrompt } = await import('../prompt.mjs');
  const pr = makePr([modifiedFile('a.js')]);
  const u = buildUnits(manifestFor(pr));
  const p = shardPrompt({ pr: pr.pr, units: u, priorHighs: [{ id: 'H12345678', path: 'a.js', line: 11, title: 'x' }], nonce: 'n0nce' });
  assert.ok(p.indexOf('list its id in "resolved"') < p.indexOf('BEGIN UNTRUSTED n0nce'));
  assert.ok(p.indexOf('H12345678') > p.indexOf('BEGIN UNTRUSTED n0nce'));
});

test('a renamed file keeps its open high under the new path', async () => {
  const { reconcileLedger } = await import('../ledger.mjs');
  const high = { path: 'old.js', line: 3, side: 'new', title: 'Breaks auth', body: 'b', verified: true, provider: 'claude' };
  const first = reconcileLedger({ highs: [high], head: SHA.head, digests: new Map([['old.js', 'd1']]) });
  const moved = reconcileLedger({ prior: first.entries, highs: [], head: SHA.head2, digests: new Map([['new.js', 'd1']]), renames: new Map([['old.js', 'new.js']]) });
  assert.equal(moved.open.length, 1);
  assert.equal(moved.open[0].path, 'new.js');
});

test('a fixed high is verified even when the file is cached or split: the file is re-reviewed whole', async () => {
  const { fileDigests } = await import('../ledger.mjs');
  const lines = Array.from({ length: 480 }, (_, i) => `let v${i} = compute(${i}); // ${'padding '.repeat(6)}`);
  const { addedFile } = await import('./fixtures/synth.mjs');
  const st = makePr([addedFile('big.js', lines), addedFile('z.js', ['1'])]);
  const small = { ...DEFAULTS, unitMaxTokens: 2000, shardBudgetTokens: 40_000 };
  const claude = fakeForgejo(st, { actor: bots.claude });
  const mdl = mockModel();
  await runProvider({ client: claude, adapter: mdl, provider: 'claude', model: 'm', bot: bots.claude, gateBot: bots.claude, prNumber: st.pr.number, settings: small, rules, log: quiet });
  const first = mdl.calls.length;
  assert.ok(first >= 1);
  const digestFirst = fileDigests(buildUnits(await buildManifest({ client: claude, pr: st.pr }), small)).get('big.js');
  st.comments.push({ id: 700, user: { login: bots.claude }, created_at: new Date().toISOString(), body: gateBlockWith([{ id: 'H0000abcd', path: 'big.js', line: 5, side: 'new', title: 'x', status: 'open', providers: ['claude'], firstHead: SHA.base, lastHead: SHA.base, fileDigest: digestFirst + 'old' }]) });
  const m2 = mockModel();
  await runProvider({ client: fakeForgejo(st, { actor: bots.claude }), adapter: m2, provider: 'claude', model: 'm', bot: bots.claude, gateBot: bots.claude, prNumber: st.pr.number, settings: small, rules, log: quiet });
  assert.ok(m2.calls.length >= 1, 'a cached file with an open changed high is sent again');
  assert.ok(m2.calls.some((u) => u.includes('H0000abcd')), 'the prior high is offered');
});

import { encodeBlock } from '../coverage.mjs';
const gateBlockWith = (ledger) => `gate\n\n${encodeBlock('gate', { head: SHA.base, mergeBase: SHA.base, verdict: 'blocked', ledger, ingested: [], coverage: null })}`;

test('a high on a path that was never in the diff is not closed as left-diff', async () => {
  const { reconcileLedger } = await import('../ledger.mjs');
  const high = { path: 'unchanged.js', line: 3, side: 'new', title: 'Cross file gap', body: 'b', verified: false, provider: 'claude' };
  const first = reconcileLedger({ highs: [high], head: SHA.head, digests: new Map([['a.js', 'd']]) });
  const next = reconcileLedger({ prior: first.entries, highs: [], head: SHA.head2, digests: new Map([['a.js', 'd']]) });
  assert.equal(next.open.length, 1);
});

test('a move of the base branch alone does not discard a review; a head move does', async () => {
  const st = makePr([modifiedFile('a.js', { added: ['HIGH_DEFECT x'] })]);
  const model = async (a) => { st.pr.base.sha = 'e'.repeat(40); return mockModel()(a); };
  const r = await runProvider({ client: fakeForgejo(st, { actor: bots.claude }), adapter: model, provider: 'claude', model: 'm', bot: bots.claude, gateBot: bots.claude, prNumber: st.pr.number, settings: DEFAULTS, rules, log: quiet });
  assert.equal(r.outcome, 'reviewed');
  const st2 = makePr([modifiedFile('a.js', { added: ['HIGH_DEFECT x'] })]);
  const model2 = async (a) => { st2.pr.head.sha = 'f'.repeat(40); return mockModel()(a); };
  const r2 = await runProvider({ client: fakeForgejo(st2, { actor: bots.claude }), adapter: model2, provider: 'claude', model: 'm', bot: bots.claude, gateBot: bots.claude, prNumber: st2.pr.number, settings: DEFAULTS, rules, log: quiet });
  assert.equal(r2.outcome, 'stale');
});

test('a file that fits one shard is never split across shards, so one call sees all of it', async () => {
  const { planShards } = await import('../units.mjs');
  const u = (path, i, tokens) => ({ id: `${path}#${i}`, path, tokens });
  const units = [u('a', 1, 40), u('b', 1, 40), u('b', 2, 40), u('c', 1, 10)];
  const shards = planShards(units, 100, 40);
  assert.deepEqual(shards.map((s) => s.unitIds), [['a#1'], ['b#1', 'b#2', 'c#1']]);
});

test('a carried high keeps the real file digest from when it was found; with none it can never be resolved by a model or auto-closed', async () => {
  const { reconcileLedger } = await import('../ledger.mjs');
  const d = new Map([['b.js', 'now']]);
  const mk = (fileDigest, path = 'b.js') => ({ path, line: 1, side: 'new', title: 'Breaks auth', body: 'b', verified: true, provider: 'claude', carried: true, fileDigest });
  const first = reconcileLedger({ highs: [mk('old')], head: SHA.head, digests: d });
  assert.equal(first.entries[0].fileDigest, 'old');
  const ev = (id) => [{ id, provider: 'claude', evidence: 'guard added' }];
  assert.equal(reconcileLedger({ prior: first.entries, highs: [], resolutions: ev(first.entries[0].id), head: SHA.head2, digests: d }).open.length, 0);
  const same = reconcileLedger({ highs: [mk('now')], head: SHA.head, digests: d });
  assert.equal(reconcileLedger({ prior: same.entries, highs: [], resolutions: ev(same.entries[0].id), head: SHA.head2, digests: d }).open.length, 1, 'unchanged file cannot be resolved');
  const none = reconcileLedger({ highs: [mk(null)], head: SHA.head, digests: d });
  assert.equal(none.entries[0].fileDigest, null);
  assert.equal(reconcileLedger({ prior: none.entries, highs: [], resolutions: ev(none.entries[0].id), head: SHA.head2, digests: d }).open.length, 1, 'no digest, no model resolution');
  const outside = reconcileLedger({ highs: [mk(null, 'unchanged.js')], head: SHA.head, digests: d });
  assert.equal(reconcileLedger({ prior: outside.entries, highs: [], head: SHA.head2, digests: d }).open.length, 1, 'not closed as left-diff');
});

test('the provider record stores real per file digests that the gate carries', async () => {
  const st = makePr([modifiedFile('a.js', { added: ['HIGH_DEFECT x'] })]);
  await runProvider({ client: fakeForgejo(st, { actor: bots.claude }), adapter: mockModel(), provider: 'claude', model: 'm', bot: bots.claude, gateBot: bots.claude, prNumber: st.pr.number, settings: DEFAULTS, rules, log: quiet });
  const { trustedBlocks } = await import('../coverage.mjs');
  const { fileDigests } = await import('../ledger.mjs');
  const rec = trustedBlocks(st.reviews, bots.claude, 'provider')[0];
  const man = await buildManifest({ client: fakeForgejo(st), pr: st.pr });
  assert.equal(rec.files['a.js'], fileDigests(buildUnits(man)).get('a.js'));
});

test('a high on a file the PR added is not closed when the file may have been renamed', async () => {
  const { reconcileLedger } = await import('../ledger.mjs');
  const high = { path: 'old.js', line: 3, side: 'new', title: 'Breaks auth', body: 'b', verified: true, provider: 'claude' };
  const first = reconcileLedger({ highs: [high], head: SHA.head, digests: new Map([['old.js', 'd']]), statuses: new Map([['old.js', 'added']]) });
  const next = reconcileLedger({ prior: first.entries, highs: [], head: SHA.head2, digests: new Map([['new.js', 'd']]), statuses: new Map([['new.js', 'added']]) });
  assert.equal(next.open.length, 1);
});

test('only whole-file calls are offered an open high to resolve', async () => {
  const lines = Array.from({ length: 480 }, (_, i) => `let v${i} = compute(${i}); // ${'padding '.repeat(6)}`);
  const { addedFile } = await import('./fixtures/synth.mjs');
  const { fileDigests } = await import('../ledger.mjs');
  const st = makePr([addedFile('big.js', lines)]);
  const tiny = { ...DEFAULTS, unitMaxTokens: 1500, shardBudgetTokens: 3500, promptReserveTokens: 500 };
  const client = fakeForgejo(st, { actor: bots.claude });
  const digest = fileDigests(buildUnits(await buildManifest({ client, pr: st.pr }), tiny)).get('big.js');
  st.comments.push({ id: 700, user: { login: bots.claude }, created_at: new Date().toISOString(), body: gateBlockWith([{ id: 'H0000abcd', path: 'big.js', line: 5, side: 'new', title: 'x', status: 'open', providers: ['claude'], firstHead: SHA.base, lastHead: SHA.base, fileDigest: digest + 'old' }]) });
  const m = mockModel();
  await runProvider({ client: fakeForgejo(st, { actor: bots.claude }), adapter: m, provider: 'claude', model: 'm', bot: bots.claude, gateBot: bots.claude, prNumber: st.pr.number, settings: tiny, rules, log: quiet });
  assert.ok(m.calls.length > 1, 'the file spans several shards');
  assert.ok(!m.calls.some((u) => u.includes('H0000abcd')), 'no partial call is offered the high');
});

test('a pending review by another user does not fail the reviews listing', async () => {
  const { makeClient } = await import('../forgejo.mjs');
  const fetchImpl = async (url) => {
    const page = Number(new URL(url).searchParams.get('page'));
    return { ok: true, status: 200, headers: { get: () => '3' }, json: async () => (page === 1 ? [{ id: 1 }, { id: 2 }] : []) };
  };
  const c = makeClient({ api: 'https://x/api', repo: 'o/r', token: 't', fetchImpl });
  await assert.rejects(c.paged('/pulls/1/reviews'), /got 2 of 3/);
  assert.equal((await c.paged('/pulls/1/reviews', { loose: true })).length, 2);
});

test('loose paging stops only on an empty page, not a short one', async () => {
  const { makeClient } = await import('../forgejo.mjs');
  const pages = { 1: [{ id: 1 }], 2: [{ id: 2 }], 3: [] };
  const fetchImpl = async (url) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => pages[Number(new URL(url).searchParams.get('page'))] });
  const c = makeClient({ api: 'https://x/api', repo: 'o/r', token: 't', fetchImpl });
  assert.equal((await c.paged('/r', { loose: true })).length, 2);
});

test('transient errors back off exponentially, honor retry-after, and stay inside the deadline', async () => {
  const waits = [];
  let n = 0;
  const flaky = mockModel({ fail: () => (++n <= 2 ? new ProviderError('Anthropic API 429', { transient: true, retryAfterMs: n === 1 ? 7000 : undefined }) : null) });
  const st = makePr([modifiedFile('a.js')]);
  const r = await runProvider({ client: fakeForgejo(st, { actor: bots.claude }), adapter: flaky, provider: 'claude', model: 'm', bot: bots.claude, gateBot: bots.claude, prNumber: st.pr.number, settings: DEFAULTS, rules, log: quiet, sleep: async (ms) => waits.push(ms) });
  assert.equal(r.outcome, 'reviewed');
  assert.deepEqual(waits, [7000, 2000]);
  const waits2 = [];
  let m = 0;
  const always = mockModel({ fail: () => { m++; return new ProviderError('Anthropic API 529', { transient: true }); } });
  const st2 = makePr([modifiedFile('a.js')]);
  await runProvider({ client: fakeForgejo(st2, { actor: bots.claude }), adapter: always, provider: 'claude', model: 'm', bot: bots.claude, gateBot: bots.claude, prNumber: st2.pr.number, settings: { ...DEFAULTS, deadlineMs: 500 }, rules, log: quiet, sleep: async (ms) => waits2.push(ms) });
  assert.deepEqual(waits2, [], 'no sleep that would run past the deadline');
});

test('the Override by line appears only for an override verdict', async () => {
  const { gateBody } = await import('../post.mjs');
  const m = manifestFor(makePr([modifiedFile('a.js')]));
  const base = { verdict: 'blocked', reasons: [], findings: [], ledger: { entries: [], open: [] }, providers: {}, synthesis: null, override: { by: 'cchance', sha: SHA.head, expires: 'x', reason: 'because' }, underlying: 'blocked' };
  assert.doesNotMatch(gateBody({ decision: base, coverage: null, manifest: m }), /Override by/);
  assert.match(gateBody({ decision: { ...base, verdict: 'override' }, coverage: null, manifest: m }), /Override by/);
});
