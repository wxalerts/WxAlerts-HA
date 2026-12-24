import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffSize, classify, fileSizes, countLines } from '../policy.mjs';
import { MAX_DIFF_CHARS, FILE_LINES, sizeExemptReason } from '../config.mjs';
import { runProvider } from '../run-provider.mjs';
import { runGate } from '../run-gate.mjs';
import { DEFAULTS } from '../config.mjs';
import { makePr, addedFile, modifiedFile, fakeForgejo, mockModel, SHA } from './fixtures/synth.mjs';

const oneLineFile = (path, chars, skip = null) => ({
  path, skip, status: 'added', additions: 1, deletions: 0,
  hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, header: '', lines: [{ t: '+', text: 'x'.repeat(chars), old: null, new: 1 }] }],
});
// "@@ -0,0 +1,1 @@" plus newline is 16 characters; a line adds its text plus 2.
const fileOf = (total) => oneLineFile('a.js', total - 16 - 2);

test('diff size boundary: 250,000 characters passes, 250,001 must be split', () => {
  assert.equal(MAX_DIFF_CHARS, 250_000);
  const at = diffSize({ files: [fileOf(250_000)] });
  assert.equal(at.chars, 250_000);
  assert.equal(at.over, false);
  assert.equal(diffSize({ files: [fileOf(250_001)] }).over, true);
});

test('files skipped by policy do not count toward the diff size', () => {
  const m = { files: [fileOf(200_000), { ...oneLineFile('yarn.lock', 100_000), skip: 'lockfile' }] };
  assert.equal(diffSize(m).over, false);
  assert.deepEqual(diffSize(m).largest.map((f) => f.path), ['a.js']);
});

test('file length: preferred 400, hard limit 500, no other tiers', () => {
  assert.deepEqual(FILE_LINES, { preferred: 400, limit: 500 });
  const k = (status, newLines, delta) => classify({ status, newLines, delta }).kind;
  assert.equal(k('added', 400, 400), 'ok');
  assert.equal(k('added', 500, 500), 'ok');
  assert.equal(k('added', 501, 501), 'block', 'added at 501');
  assert.equal(k('modified', 500, 20), 'ok', 'grows from 480 to 500');
  assert.equal(k('modified', 510, 30), 'block', 'grows from 480 to 510');
  assert.equal(k('modified', 501, 1), 'block', 'grows from 500 to 501');
  assert.equal(k('modified', 501, 0), 'debt', 'already 501, not grown');
  assert.equal(k('modified', 901, 1), 'block', 'already over and grows');
  assert.equal(k('modified', 700, -200), 'debt', 'shrinks from 900 to 700');
  assert.equal(k('modified', 900, 0), 'debt', 'untouched in size');
  assert.equal(k('modified', 450, 300), 'ok');
});

test('exemptions come from the base config only', () => {
  assert.equal(sizeExemptReason('crates/app/tests/fixtures/big.json'), 'test fixture');
  assert.equal(sizeExemptReason('crates/app/tests/db/schema.sql'), 'SQL schema mirror');
  assert.equal(sizeExemptReason('src/__snapshots__/a.snap'), 'snapshot');
  assert.equal(sizeExemptReason('vendor/lib.js'), 'vendored code');
  assert.equal(sizeExemptReason('migrations/0040_core.sql'), null);
  assert.equal(sizeExemptReason('src/schema.sql'), null);
});

const manifestWith = (files) => ({ head: SHA.head, files });

test('head line counts come from the hunks when decisive, otherwise from the head blob', async () => {
  const big = { ...oneLineFile('big.rs', 10), additions: 501 };
  const mod = { path: 'm.rs', status: 'modified', additions: 1, deletions: 0, hunks: [{ oldStart: 5, oldLines: 1, newStart: 5, newLines: 2, header: '', lines: [{ t: ' ', text: 'a', old: 5, new: 5 }, { t: '+', text: 'b', old: null, new: 6 }] }] };
  const fetched = [];
  const r = await fileSizes(manifestWith([big, mod]), async (p) => { fetched.push(p); return Buffer.from('x\n'.repeat(501)); });
  assert.deepEqual(fetched, ['m.rs']);
  assert.deepEqual(r.blocking.map((f) => [f.path, f.why]), [['big.rs', 'new file over 500 lines'], ['m.rs', 'grows past 500 lines']]);
  const failed = await fileSizes(manifestWith([mod]), async () => { throw new Error('404'); });
  assert.match(failed.problems[0], /could not count the lines of m.rs/);
  assert.equal(countLines(Buffer.from('a\nb')), 2);
  assert.equal(countLines(Buffer.from('a\nb\n')), 2);
});

const bots = { claude: 'claude-reviewer', codex: 'codex-reviewer' };
const quiet = () => {};
const review = (st, m) => runProvider({ client: fakeForgejo(st), adapter: m, provider: 'claude', model: 'm', bot: 'claude-reviewer', gateBot: 'claude-reviewer', prNumber: st.pr.number, settings: DEFAULTS, rules: { text: '', digest: 'r' }, log: quiet });
const gate = (st) => runGate({ client: fakeForgejo(st), prNumber: st.pr.number, bots, gateBot: 'claude-reviewer', settings: DEFAULTS, rules: { text: '', digest: 'r' }, log: quiet });
const lines = (n) => Array.from({ length: n }, (_, i) => `l${i}`);

test('a new file at 501 lines blocks and no model is called; the message says what to do', async () => {
  const st = makePr([addedFile('src/big.rs', lines(501)), addedFile('src/ok.rs', lines(500))]);
  const m = mockModel();
  assert.equal((await review(st, m)).outcome, 'policy');
  assert.equal(m.calls.length, 0);
  const g = await gate(st);
  assert.equal(g.verdict, 'blocked');
  const body = st.comments.at(-1).body;
  assert.match(body, /1 file over 500 lines: move code into helper files/);
  assert.match(body, /src\/big\.rs: 501 lines, new file over 500 lines/);
  assert.doesNotMatch(body, /src\/ok\.rs: \d+ lines/);
  assert.doesNotMatch(body, /justif/i);
});

test('a file grown from 480 to 510 lines blocks', async () => {
  const change = modifiedFile('src/grow.rs', { added: lines(30), removed: [] });
  change.headLines = 510;
  const st = makePr([change]);
  await review(st, mockModel());
  const g = await gate(st);
  assert.equal(g.verdict, 'blocked');
  assert.match(st.comments.at(-1).body, /src\/grow\.rs: 480 to 510 lines, grows past 500 lines/);
});

test('a file at 900 shrunk to 700 is debt and does not block', async () => {
  const change = modifiedFile('src/old.rs', { added: lines(1), removed: lines(201) });
  change.headLines = 700;
  const st = makePr([change]);
  await review(st, mockModel());
  const g = await gate(st);
  assert.equal(g.verdict, 'clean');
  assert.match(st.comments.at(-1).body, /not grown by this PR \(not blocking\):\n- src\/old\.rs: 700 lines/);
});

test('an oversized file touched without growing is reported as existing debt only', async () => {
  const change = modifiedFile('src/old.rs', { added: ['n'], removed: ['o'] });
  change.headLines = 900;
  const st = makePr([change]);
  await review(st, mockModel());
  const g = await gate(st);
  assert.equal(g.verdict, 'clean');
  assert.match(st.comments.at(-1).body, /not grown by this PR \(not blocking\):\n- src\/old\.rs: 900 lines/);
});

test('a File length justification line in the body has no effect', async () => {
  const st = makePr([addedFile('src/big.rs', lines(501))], { body: 'File length justification: src/big.rs: generated parser table kept in one place' });
  const m = mockModel();
  assert.equal((await review(st, m)).outcome, 'policy');
  assert.equal(m.calls.length, 0);
  const g = await gate(st);
  assert.equal(g.verdict, 'blocked');
  assert.doesNotMatch(st.comments.at(-1).body, /justified in the PR body|generated parser table/);
});

test('exempt paths stay exempt however long they are', async () => {
  const st = makePr([addedFile('tests/fixtures/big.json', lines(3000)), addedFile('src/api.generated.ts', lines(900)), addedFile('vendor/lib.js', lines(900))]);
  await review(st, mockModel());
  const g = await gate(st);
  assert.equal(g.verdict, 'clean');
  assert.match(st.comments.at(-1).body, /Exempt from the file length limit:\n- tests\/fixtures\/big\.json: test fixture/);
});
