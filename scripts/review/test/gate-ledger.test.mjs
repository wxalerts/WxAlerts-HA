import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide } from '../gate.mjs';
import { reconcileLedger, fileDigests } from '../ledger.mjs';
import { findOverride, findDispositions } from '../override.mjs';
import { parseDiff } from '../diff.mjs';
import { reconcile } from '../manifest.mjs';
import { buildUnits } from '../units.mjs';
import { makePr, modifiedFile, addedFile, SHA } from './fixtures/synth.mjs';
import { REVIEWER_VERSION } from '../config.mjs';

const setup = () => {
  const pr = makePr([modifiedFile('a.js', { added: ['x'] }), addedFile('b.js', ['1', '2']), addedFile('yarn.lock', ['z'])]);
  const { files, problems } = reconcile(pr.files, parseDiff(pr.diff));
  const manifest = { repo: 'o/r', pr: 7, base: SHA.base, mergeBase: SHA.base, head: SHA.head, files, problems };
  return { manifest, units: buildUnits(manifest) };
};

// A provider block that covered `ids` (default: all required units).
function block(provider, units, { ids, findings = {}, head = SHA.head, synth = true, status = 'ok', resolved = [] } = {}) {
  const req = units.filter((u) => !u.skip && !u.failed);
  const cover = new Set(ids || req.map((u) => u.id));
  const out = {};
  for (const u of req) out[u.id] = cover.has(u.id) ? { status, digest: u.digest, findings: findings[u.id] || [] } : { status: 'failed', digest: u.digest, error: 'timeout' };
  return {
    provider, model: 'm', head, base: SHA.base, mergeBase: SHA.base, reviewer: REVIEWER_VERSION, units: out, calls: 1, resolved,
    synthesis: synth ? { status: 'implied', units: [...cover], findings: [], complete: true } : { status: 'failed', units: [] },
  };
}
const high = (path, line, title = 'Breaks auth') => ({ path, line, side: 'new', severity: 'high', title, body: 'b', verified: true });

test('both providers clean with complete coverage passes', () => {
  const { manifest, units } = setup();
  const d = decide({ manifest, units, blocks: { claude: block('claude', units), codex: block('codex', units) } });
  assert.equal(d.verdict, 'clean');
  assert.equal(d.pass, true);
  assert.deepEqual(d.unitStatus.get('a.js#1').by, ['claude', 'codex']);
});

test('one provider down with complete coverage from the other passes', () => {
  const { manifest, units } = setup();
  const d = decide({ manifest, units, blocks: { claude: block('claude', units), codex: null }, outcomes: { codex: 'unavailable' } });
  assert.equal(d.verdict, 'clean');
  assert.equal(d.providers.codex.status, 'unavailable');
});

test('both providers down blocks', () => {
  const { manifest, units } = setup();
  const d = decide({ manifest, units, blocks: { claude: null, codex: null } });
  assert.equal(d.verdict, 'incomplete');
  assert.equal(d.pass, false);
  assert.ok(d.reasons.includes('both providers unavailable'));
});

test('zero highs with one uncovered unit is incomplete and blocks', () => {
  const { manifest, units } = setup();
  const d = decide({ manifest, units, blocks: { claude: block('claude', units, { ids: ['a.js#1'], synth: false }), codex: null } });
  assert.equal(d.verdict, 'incomplete');
  assert.equal(d.unitStatus.get('b.js#1').covered, false);
});

test('complementary partial coverage passes only with a complete cross file pass', () => {
  const { manifest, units } = setup();
  const a = block('claude', units, { ids: ['a.js#1'], synth: false });
  const b = block('codex', units, { ids: ['b.js#1'], synth: false });
  assert.equal(decide({ manifest, units, blocks: { claude: a, codex: b } }).verdict, 'incomplete');
  b.synthesis = { status: 'ok', units: ['a.js#1', 'b.js#1'], findings: [], complete: true };
  assert.equal(decide({ manifest, units, blocks: { claude: a, codex: b } }).verdict, 'clean');
});

test('a high from either provider blocks, even when the other is clean', () => {
  const { manifest, units } = setup();
  const d = decide({ manifest, units, blocks: { claude: block('claude', units), codex: block('codex', units, { findings: { 'b.js#1': [high('b.js', 1)] } }) } });
  assert.equal(d.verdict, 'blocked');
  assert.equal(d.ledger.open.length, 1);
});

test('a high from a call that failed coverage still blocks', () => {
  const { manifest, units } = setup();
  const c = block('claude', units);
  c.units['b.js#1'] = { status: 'failed', digest: units.find((u) => u.id === 'b.js#1').digest, error: 'no note', findings: [high('b.js', 2)] };
  assert.equal(decide({ manifest, units, blocks: { claude: c, codex: null } }).verdict, 'blocked');
});

test('data for another head or for changed unit content is ignored', () => {
  const { manifest, units } = setup();
  const old = block('claude', units, { head: SHA.head2 });
  assert.equal(decide({ manifest, units, blocks: { claude: old, codex: null } }).verdict, 'incomplete');
  const changed = block('claude', units);
  changed.units['a.js#1'].digest = 'f'.repeat(64);
  assert.equal(decide({ manifest, units, blocks: { claude: changed, codex: null } }).verdict, 'incomplete');
});

test('manifest problems make the verdict incomplete', () => {
  const { manifest, units } = setup();
  manifest.problems = ['raw diff has a file the file list does not: x'];
  assert.equal(decide({ manifest, units, blocks: { claude: block('claude', units), codex: null } }).verdict, 'incomplete');
});

test('draft is reported as not reviewed and fails', () => {
  const { manifest, units } = setup();
  const d = decide({ manifest, units, blocks: {}, draft: true });
  assert.equal(d.verdict, 'not-reviewed');
  assert.equal(d.pass, false);
});

test('ledger: a confirmed high survives rephrasing, line shifts and a reviewer not repeating it', () => {
  const { units } = setup();
  const digests = fileDigests(units);
  const first = reconcileLedger({ highs: [{ ...high('b.js', 10, 'Missing auth check on refund'), provider: 'claude' }], head: SHA.head, digests });
  const id = first.open[0].id;
  const shifted = reconcileLedger({ prior: first.entries, highs: [{ ...high('b.js', 18, 'Missing authorization check on refund'), provider: 'codex' }], head: SHA.head2, digests });
  assert.equal(shifted.entries.length, 1, 'same problem a few lines lower is one entry');
  const rephrased = reconcileLedger({ prior: shifted.entries, highs: [{ ...high('b.js', 40, 'Refund endpoint lacks authorization'), provider: 'codex' }], head: SHA.head2, digests });
  assert.ok(rephrased.open.some((e) => e.id === id), 'a rephrased report never closes the original');
  const silent = reconcileLedger({ prior: rephrased.entries, highs: [], head: 'e'.repeat(40), digests });
  assert.ok(silent.open.some((e) => e.id === id));
});

test('ledger: a reviewer resolution counts only when the file changed and nobody re-reports it', () => {
  const { units } = setup();
  const d1 = fileDigests(units);
  const first = reconcileLedger({ highs: [{ ...high('b.js', 1), provider: 'claude' }], head: SHA.head, digests: d1 });
  const id = first.open[0].id;
  const same = reconcileLedger({ prior: first.entries, highs: [], resolutions: [{ id, provider: 'claude', evidence: 'fixed' }], head: SHA.head2, digests: d1 });
  assert.equal(same.open.length, 1);
  const d2 = new Map(d1); d2.set('b.js', 'changed');
  const reported = reconcileLedger({ prior: first.entries, highs: [{ ...high('b.js', 1), provider: 'codex' }], resolutions: [{ id, provider: 'claude', evidence: 'fixed' }], head: SHA.head2, digests: d2 });
  assert.equal(reported.open.length, 1);
  const fixed = reconcileLedger({ prior: first.entries, highs: [], resolutions: [{ id, provider: 'claude', evidence: 'guard added' }], head: SHA.head2, digests: d2 });
  assert.equal(fixed.open.length, 0);
  assert.equal(fixed.entries[0].disposition.kind, 'verified-fixed');
});

test('ledger: maintainer dispositions close a high; false positive stays closed if repeated', () => {
  const { units } = setup();
  const digests = fileDigests(units);
  const first = reconcileLedger({ highs: [{ ...high('b.js', 1), provider: 'claude' }], head: SHA.head, digests });
  const id = first.open[0].id;
  const fp = reconcileLedger({ prior: first.entries, highs: [{ ...high('b.js', 1), provider: 'claude' }], dispositions: [{ id, kind: 'false-positive', by: 'cchance', reason: 'guarded upstream' }], head: SHA.head2, digests });
  assert.equal(fp.open.length, 0);
  const fixed = reconcileLedger({ prior: first.entries, highs: [], dispositions: [{ id, kind: 'fixed', by: 'cchance', reason: 'see commit' }], head: SHA.head2, digests });
  const back = reconcileLedger({ prior: fixed.entries, highs: [{ ...high('b.js', 1), provider: 'codex' }], head: 'e'.repeat(40), digests });
  assert.equal(back.open.length, 1);
});

const comment = (id, login, body, created = '2026-12-22T10:00:00Z') => ({ id, user: { login }, body, created_at: created });
const NOW = new Date('2026-12-22T12:00:00Z');

test('override applies only to the exact head, before expiry, from a maintainer', () => {
  const m = ['cchance'];
  const ok = `/review-override ${SHA.head} expires 2026-12-24T00:00Z reason: launch blocked on reviewer outage`;
  assert.ok(findOverride([comment(1, 'cchance', ok)], { head: SHA.head, maintainers: m, now: NOW }).valid);
  assert.equal(findOverride([comment(1, 'cchance', ok)], { head: SHA.head2, maintainers: m, now: NOW }).valid, null);
  assert.match(findOverride([comment(1, 'someone', ok)], { head: SHA.head, maintainers: m, now: NOW }).ignored[0].invalid, /maintainer/);
  const expired = ok.replace('2026-12-24T00:00Z', '2026-12-22T11:00Z');
  assert.match(findOverride([comment(1, 'cchance', expired)], { head: SHA.head, maintainers: m, now: NOW }).ignored[0].invalid, /expired/);
  const tooLong = ok.replace('2026-12-24T00:00Z', '2027-01-30T00:00Z');
  assert.match(findOverride([comment(1, 'cchance', tooLong)], { head: SHA.head, maintainers: m, now: NOW }).ignored[0].invalid, /more than 7 days/);
});

test('an override is reported as an override, never as clean, and nothing applies one by default', () => {
  const { manifest, units } = setup();
  const ov = { by: 'cchance', sha: SHA.head, expires: 'x', reason: 'outage' };
  const d = decide({ manifest, units, blocks: { claude: null, codex: null }, override: ov });
  assert.equal(d.verdict, 'override');
  assert.equal(d.underlying, 'incomplete');
  assert.equal(d.pass, true);
  assert.equal(decide({ manifest, units, blocks: { claude: null, codex: null } }).pass, false);
});

test('dispositions are taken only from maintainers', () => {
  const cs = [comment(1, 'someone', '/review-disposition H12345678 fixed it is fine'), comment(2, 'cchance', '/review-disposition H12345678 false-positive guarded by middleware')];
  const d = findDispositions(cs, { maintainers: ['cchance'] });
  assert.deepEqual(d.map((x) => [x.by, x.kind]), [['cchance', 'false-positive']]);
});

test('ledger: a false positive does not swallow an unrelated high nearby', () => {
  const { units } = setup();
  const digests = fileDigests(units);
  const first = reconcileLedger({ highs: [{ ...high('b.js', 10, 'Unused variable shadows config'), provider: 'claude' }], head: SHA.head, digests });
  const fp = reconcileLedger({ prior: first.entries, highs: [], dispositions: [{ id: first.open[0].id, kind: 'false-positive', by: 'cchance', reason: 'intended', comment: 1 }], head: SHA.head, digests });
  const next = reconcileLedger({ prior: fp.entries, highs: [{ ...high('b.js', 12, 'SQL injection in refund lookup'), provider: 'codex' }], head: SHA.head2, digests });
  assert.equal(next.open.length, 1);
  assert.equal(next.open[0].title, 'SQL injection in refund lookup');
});

test('ledger: a fixed disposition is applied once; a reopened high needs a new one', () => {
  const { units } = setup();
  const digests = fileDigests(units);
  const first = reconcileLedger({ highs: [{ ...high('b.js', 1), provider: 'claude' }], head: SHA.head, digests });
  const disp = [{ id: first.open[0].id, kind: 'fixed', by: 'cchance', reason: 'see commit', comment: 42 }];
  const fixed = reconcileLedger({ prior: first.entries, highs: [], dispositions: disp, head: SHA.head2, digests });
  assert.equal(fixed.open.length, 0);
  const reopened = reconcileLedger({ prior: fixed.entries, highs: [{ ...high('b.js', 1), provider: 'codex' }], dispositions: disp, head: 'e'.repeat(40), digests });
  assert.equal(reopened.open.length, 1);
  const silent = reconcileLedger({ prior: reopened.entries, highs: [], dispositions: disp, head: 'f'.repeat(40), digests });
  assert.equal(silent.open.length, 1);
});

test('unrelated highs near each other stay separate entries', () => {
  const { units } = setup();
  const r = reconcileLedger({ highs: [{ ...high('b.js', 10, 'SQL injection in lookup'), provider: 'claude' }, { ...high('b.js', 14, 'Refund skips the ownership check'), provider: 'claude' }], head: SHA.head, digests: fileDigests(units) });
  assert.equal(r.open.length, 2);
});

test('data from another base, reviewer version or repo rules is not accepted', () => {
  const { manifest, units } = setup();
  const ok = block('claude', units);
  assert.equal(decide({ manifest, units, blocks: { claude: { ...ok, mergeBase: 'a'.repeat(40) }, codex: null } }).verdict, 'incomplete');
  assert.equal(decide({ manifest, units, blocks: { claude: { ...ok, reviewer: '1.0.0' }, codex: null } }).verdict, 'incomplete');
  assert.equal(decide({ manifest, units, blocks: { claude: { ...ok, rules: 'x' }, codex: null }, rulesDigest: 'y' }).verdict, 'incomplete');
  assert.equal(decide({ manifest, units, blocks: { claude: { ...ok, rules: 'y' }, codex: null }, rulesDigest: 'y' }).verdict, 'clean');
});

test('identical titles far apart stay separate; a fixed disposition holds against replays of its own head', () => {
  const { units } = setup();
  const digests = fileDigests(units);
  const two = reconcileLedger({ highs: [{ ...high('b.js', 10, 'Missing auth check'), provider: 'claude' }, { ...high('b.js', 300, 'Missing auth check'), provider: 'claude' }], head: SHA.head, digests });
  assert.equal(two.open.length, 2);
  const one = reconcileLedger({ highs: [{ ...high('b.js', 1), provider: 'claude' }], head: SHA.head, digests });
  const disp = [{ id: one.open[0].id, kind: 'fixed', by: 'cchance', reason: 'fixed locally', comment: 7 }];
  const replay = reconcileLedger({ prior: one.entries, highs: [{ ...high('b.js', 1), provider: 'claude' }], dispositions: disp, head: SHA.head, digests });
  assert.equal(replay.open.length, 0);
  const later = reconcileLedger({ prior: replay.entries, highs: [{ ...high('b.js', 1), provider: 'claude' }], dispositions: disp, head: SHA.head2, digests });
  assert.equal(later.open.length, 1);
});

test('a disposition is bound to the head the maintainer saw, not a later head', () => {
  const { units } = setup();
  const digests = fileDigests(units);
  const one = reconcileLedger({ highs: [{ ...high('b.js', 1), provider: 'claude' }], head: SHA.head, digests });
  const disp = [{ id: one.open[0].id, kind: 'fixed', by: 'cchance', reason: 'fixed in next push', comment: 9 }];
  const atB = reconcileLedger({ prior: one.entries, highs: [{ ...high('b.js', 1), provider: 'claude' }], dispositions: disp, head: SHA.head2, digests });
  assert.equal(atB.open.length, 1, 'a regression on the next head reopens');
});
