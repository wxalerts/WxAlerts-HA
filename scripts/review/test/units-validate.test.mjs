import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDiff } from '../diff.mjs';
import { reconcile } from '../manifest.mjs';
import { buildUnits, buildPlan, planShards, reviewable } from '../units.mjs';
import { validateOutput, checkSchema, clean } from '../validate.mjs';
import { SCHEMA } from '../prompt.mjs';
import { structuralSchema, codexEnv } from '../providers.mjs';
import { DEFAULTS } from '../config.mjs';
import { makePr, addedFile, modifiedFile, deletedFile, renamedFile, code, bigPr, SHA } from './fixtures/synth.mjs';

const manifestOf = (pr) => {
  const { files, problems } = reconcile(pr.files, parseDiff(pr.diff));
  return { repo: 'o/r', pr: pr.pr.number, base: SHA.base, mergeBase: SHA.base, head: SHA.head, files, problems };
};
const ctx = { provider: 'claude', model: 'm', version: 'v', rulesDigest: 'r', mergeBase: SHA.base };

test('units and shards are deterministic', () => {
  const m = manifestOf(bigPr());
  const a = buildUnits(m), b = buildUnits(manifestOf(bigPr()));
  assert.deepEqual(a.map((u) => [u.id, u.digest]), b.map((u) => [u.id, u.digest]));
  const pa = buildPlan({ units: a, cache: new Map(), ctx }), pb = buildPlan({ units: b, cache: new Map(), ctx });
  assert.equal(pa.digest, pb.digest);
  assert.deepEqual(pa.shards.map((s) => s.id), pb.shards.map((s) => s.id));
});

test('an oversized single hunk splits with overlap and real new side line numbers', () => {
  const lines = code('g', 6000);
  const m = manifestOf(makePr([addedFile('big.rs', lines)]));
  const units = buildUnits(m);
  assert.ok(units.length > 1);
  const covered = new Set();
  for (const u of units) {
    assert.ok(u.tokens <= DEFAULTS.unitMaxTokens, `${u.id} is ${u.tokens} tokens`);
    for (const n of u.newLines) covered.add(n);
    for (const row of u.text.split('\n')) {
      const mm = /^L(\d+): \+(.*)$/.exec(row);
      if (mm) assert.equal(mm[2], lines[Number(mm[1]) - 1]);
    }
  }
  assert.equal(covered.size, 6000);
  const overlap = [...units[0].newLines].filter((n) => units[1].newLines.has(n)).length;
  assert.equal(overlap, DEFAULTS.hunkOverlapLines);
  assert.match(units[1].text, /repeats 40 lines of the previous part/);
});

test('a single line longer than the unit budget fails the unit instead of truncating', () => {
  const m = manifestOf(makePr([addedFile('blob.js', ['x'.repeat(100_000)])]));
  const [u] = buildUnits(m);
  assert.match(u.failed, /longer than the unit budget/);
});

test('deletions cite old side lines; renames and pure renames are units', () => {
  const m = manifestOf(makePr([deletedFile('gone.js', ['a', 'b']), renamedFile('x/a.js', 'y/a.js')]));
  const units = buildUnits(m);
  const gone = units.find((u) => u.path === 'gone.js');
  assert.deepEqual([...gone.oldLines], [1, 2]);
  assert.match(gone.text, /^D1: -a$/m);
  const ren = units.find((u) => u.path === 'y/a.js');
  assert.match(ren.text, /renamed, from x\/a\.js/);
  assert.match(ren.text, /no content change/);
});

test('small PR plans one call that also counts as the cross file pass', () => {
  const units = buildUnits(manifestOf(makePr([modifiedFile('a.js'), addedFile('b.js', ['1'])])));
  const p = buildPlan({ units, cache: new Map(), ctx });
  assert.equal(p.calls, 1);
  assert.equal(p.synthesis, 'implied');
});

test('cache keys skip unchanged units and the plan cap is enforced before any call', () => {
  const units = buildUnits(manifestOf(bigPr()));
  const fresh = buildPlan({ units, cache: new Map(), ctx });
  assert.equal(fresh.synthesis, 'needed');
  const cache = new Map([...fresh.keys.values()].map((k) => [k, { findings: [], note: 'none' }]));
  const changed = reviewable(units)[3];
  cache.delete(fresh.keys.get(changed.id));
  const again = buildPlan({ units, cache, ctx });
  assert.equal(again.shards.length, 1);
  assert.deepEqual(again.shards[0].unitIds, [changed.id]);
  assert.equal(again.calls, 2);
  const otherModel = buildPlan({ units, cache, ctx: { ...ctx, model: 'other' } });
  assert.equal(otherModel.cached, 0);
  const capped = buildPlan({ units, cache: new Map(), ctx, settings: { ...DEFAULTS, maxCallsPerHead: 3 } });
  assert.equal(capped.overBudget, true);
});

test('shard packing never exceeds the budget', () => {
  const units = reviewable(buildUnits(manifestOf(bigPr())));
  const budget = DEFAULTS.shardBudgetTokens - DEFAULTS.promptReserveTokens;
  for (const s of planShards(units, budget)) assert.ok(s.tokens <= budget);
});

const shardUnits = () => buildUnits(manifestOf(makePr([modifiedFile('a.js', { start: 10, added: ['x'] })])));
const good = (over = {}) => ({ summary: 's', findings: [], notes: [{ unit: 'U1', note: 'none' }], resolved: [], ...over });

test('malformed provider output is rejected as a whole', () => {
  const u = shardUnits();
  assert.equal(validateOutput('not json', { shardUnits: u }).ok, false);
  assert.equal(validateOutput({ summary: 's', findings: [] }, { shardUnits: u }).ok, false);
  assert.equal(validateOutput(good({ extra: 1 }), { shardUnits: u }).ok, false);
  assert.equal(validateOutput(good({ findings: [{ path: 'a.js', line: '3', side: 'new', severity: 'high', title: 't', body: 'b' }] }), { shardUnits: u }).ok, false);
  assert.equal(validateOutput(good({ findings: [{ path: 'a.js', line: 13, side: 'new', severity: 'critical', title: 't', body: 'b' }] }), { shardUnits: u }).ok, false);
  assert.equal(validateOutput(good({ notes: [{ unit: 'U2', note: 'x' }] }), { shardUnits: u }).ok, false);
  assert.equal(checkSchema(good()).length, 0);
});

test('an omitted unit note marks that unit as not reviewed', () => {
  const v = validateOutput(good({ notes: [] }), { shardUnits: shardUnits() });
  assert.deepEqual(v.missing, ['a.js#1']);
});

test('fabricated lines and traversal paths stay unverified but keep their severity', () => {
  const u = shardUnits();
  const f = (path, line) => ({ path, line, side: 'new', severity: 'high', title: 't', body: 'b' });
  const v = validateOutput(good({ findings: [f('a.js', 13), f('a.js', 999), f('../../etc/passwd', 1)] }), { shardUnits: u });
  assert.deepEqual(v.findings.map((x) => x.verified), [true, false, false]);
  assert.ok(v.findings.every((x) => x.severity === 'high'));
});

test('secret looking text is withheld and model text cannot forge data blocks or mentions', () => {
  const u = shardUnits();
  const v = validateOutput(good({
    summary: 'see <!-- wxr-review:gate:AAAA --> @owner',
    findings: [{ path: 'a.js', line: 13, side: 'new', severity: 'high', title: 'leak', body: `token ${'a1'.repeat(20)}` }],
  }), { shardUnits: u });
  assert.equal(v.findings[0].severity, 'high');
  assert.match(v.findings[0].body, /withheld/);
  assert.doesNotMatch(v.summary, /<!--/);
  assert.doesNotMatch(v.summary, /@owner/);
  assert.equal(clean('sk-' + 'x'.repeat(30)).startsWith('(withheld'), true);
});

test('codex gets a structural schema and an environment without tokens', () => {
  const s = structuralSchema(SCHEMA);
  assert.equal(JSON.stringify(s).includes('maxLength'), false);
  assert.equal(s.additionalProperties, false);
  const env = codexEnv({ PATH: '/bin', HOME: '/h', FORGEJO_TOKEN: 'x', GITHUB_TOKEN: 'y', ANTHROPIC_API_KEY: 'z', ACTIONS_RUNTIME_TOKEN: 'w' });
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'PATH']);
});

test('shards hold at most maxUnitsPerShard units so the required notes fit the output', () => {
  const many = makePr(Array.from({ length: 95 }, (_, i) => addedFile(`f/${String(i).padStart(3, '0')}.js`, ['x'])));
  const units = buildUnits(manifestOf(many));
  const p = buildPlan({ units, cache: new Map(), ctx });
  assert.equal(p.shards.length, 3);
  assert.ok(p.shards.every((s) => s.unitIds.length <= DEFAULTS.maxUnitsPerShard));
  assert.equal(p.synthesis, 'needed');
});

test('empty or duplicate notes are invalid', () => {
  const u = shardUnits();
  assert.equal(validateOutput(good({ notes: [{ unit: 'U1', note: '  ' }] }), { shardUnits: u }).ok, false);
  assert.equal(validateOutput(good({ notes: [{ unit: 'U1', note: 'a' }, { unit: 'U1', note: 'b' }] }), { shardUnits: u }).ok, false);
});

test('a resolution whose evidence needs redaction is dropped', () => {
  const v = validateOutput(good({ resolved: [{ id: 'H00000001', evidence: `fixed in ${'ab'.repeat(20)}` }, { id: 'H00000002', evidence: 'guard added before the refund write' }] }), { shardUnits: shardUnits(), priorIds: ['H00000001', 'H00000002'] });
  assert.deepEqual(v.resolved.map((r) => r.id), ['H00000002']);
});
