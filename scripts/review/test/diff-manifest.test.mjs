import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDiff, unquotePath, diffLines, hunksFromOps, splitText } from '../diff.mjs';
import { reconcile, rebuildFromBlobs, buildManifest, StaleHeadError } from '../manifest.mjs';
import { makeClient } from '../forgejo.mjs';
import { makePr, modifiedFile, addedFile, deletedFile, renamedFile, binaryFile, fakeForgejo, SHA } from './fixtures/synth.mjs';

test('parses renames, deletions, binaries and new side line numbers', () => {
  const { diff } = makePr([
    modifiedFile('a.js', { start: 40, added: ['x', 'y'], removed: ['z'] }),
    deletedFile('gone.js', ['one', 'two']),
    renamedFile('old/name.js', 'new/name.js'),
    binaryFile('img.png'),
  ]);
  const files = parseDiff(diff);
  const a = files.get('a.js');
  assert.equal(a.additions, 2);
  assert.equal(a.deletions, 1);
  const added = a.hunks[0].lines.filter((l) => l.t === '+');
  assert.deepEqual(added.map((l) => l.new), [43, 44]);
  assert.equal(a.hunks[0].lines.find((l) => l.t === '-').old, 43);
  assert.equal(files.get('gone.js').status, 'deleted');
  assert.deepEqual(files.get('gone.js').hunks[0].lines.map((l) => l.old), [1, 2]);
  assert.equal(files.get('new/name.js').oldPath, 'old/name.js');
  assert.equal(files.get('new/name.js').status, 'renamed');
  assert.equal(files.get('img.png').binary, true);
});

test('unquotes git octal escaped UTF-8 paths and keeps UTF-8 content', () => {
  assert.equal(unquotePath('"b/caf\\303\\251 \\"q\\".txt"'), 'b/café "q".txt');
  const raw = 'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"\nindex 1..2 100644\n--- "a/caf\\303\\251.txt"\n+++ "b/caf\\303\\251.txt"\n@@ -1 +1 @@\n-älter\n+neuer ✓\n';
  const f = parseDiff(raw).get('café.txt');
  assert.ok(f);
  assert.equal(f.hunks[0].lines[1].text, 'neuer ✓');
  assert.equal(f.hunks[0].lines[1].new, 1);
});

test('local diff rebuilds the exact change with correct line numbers', () => {
  const a = splitText('1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n');
  const b = splitText('1\n2\nthree\n4\n5\n6\n7\n8\n9\n10\neleven\n');
  const ops = diffLines(a, b);
  assert.deepEqual(ops.filter((o) => o.t !== '-').map((o) => o.text), b);
  assert.deepEqual(ops.filter((o) => o.t !== '+').map((o) => o.text), a);
  const hunks = hunksFromOps(ops);
  const plus = hunks.flatMap((h) => h.lines.filter((l) => l.t === '+'));
  assert.deepEqual(plus.map((l) => [l.new, l.text]), [[3, 'three'], [11, 'eleven']]);
  assert.equal(hunks.flatMap((h) => h.lines.filter((l) => l.t === '-'))[0].old, 3);
});

test('local diff falls back to a full replacement past the edit cap', () => {
  const ops = diffLines(['a', 'b'], ['c', 'd'], 0);
  assert.deepEqual(ops.map((o) => o.t), ['-', '-', '+', '+']);
});

test('reconcile flags missing files, count mismatches and extra diff files', () => {
  const pr = makePr([modifiedFile('a.js'), addedFile('b.js', ['1', '2'])]);
  const parsed = parseDiff(pr.diff);
  parsed.delete('b.js');
  const files = structuredClone(pr.files);
  files[0].additions = 5;
  const extra = parseDiff(addedFile('c.js', ['x']).diff);
  for (const [k, v] of extra) parsed.set(k, v);
  const r = reconcile(files, parsed);
  assert.match(r.files[0].needsBlobs, /file list says \+5/);
  assert.equal(r.files[1].needsBlobs, 'missing from the raw diff');
  assert.deepEqual(r.problems, ['raw diff has a file the file list does not: c.js']);
});

test('skip policy is narrow and recorded; SQL, workflows and SVG are reviewed', () => {
  const pr = makePr([
    addedFile('package-lock.json', ['{}']), addedFile('app.min.js', ['x']), binaryFile('a.png'),
    addedFile('db/m.sql', ['select 1;']), addedFile('.forgejo/workflows/x.yml', ['on: push']), addedFile('icon.svg', ['<svg/>']),
  ]);
  const r = reconcile(pr.files, parseDiff(pr.diff));
  const skip = Object.fromEntries(r.files.map((f) => [f.path, f.skip]));
  assert.equal(skip['package-lock.json'], 'lockfile');
  assert.equal(skip['app.min.js'], 'minified bundle');
  assert.equal(skip['a.png'], 'binary asset');
  assert.equal(skip['db/m.sql'], null);
  assert.equal(skip['.forgejo/workflows/x.yml'], null);
  assert.equal(skip['icon.svg'], null);
});

test('a file missing from a size limited diff is rebuilt from blobs at exact SHAs', async () => {
  const pr = makePr([modifiedFile('a.js'), modifiedFile('big.js', { added: ['n1', 'n2'], removed: ['o1'] })]);
  const st = { ...pr, diff: modifiedFile('a.js').diff + '\n' };
  st.blobs = { [`big.js@${SHA.base}`]: 'k\no1\nk2\n', [`big.js@${SHA.head}`]: 'k\nn1\nn2\nk2\n' };
  const m = await buildManifest({ client: fakeForgejo(st), pr: pr.pr });
  const big = m.files.find((f) => f.path === 'big.js');
  assert.equal(big.source, 'blobs');
  assert.deepEqual(big.hunks[0].lines.filter((l) => l.t === '+').map((l) => l.new), [2, 3]);
});

test('a file that cannot be rebuilt is an error, never silently dropped', async () => {
  const f = { path: 'x.js', oldPath: 'x.js', status: 'modified', needsBlobs: 'missing' };
  await rebuildFromBlobs(f, { fetchBlob: async () => { throw new Error('404'); }, mergeBase: SHA.base, head: SHA.head });
  assert.match(f.error, /could not rebuild/);
  const big = { path: 'y.js', oldPath: 'y.js', status: 'added' };
  await rebuildFromBlobs(big, { fetchBlob: async () => Buffer.alloc(10), mergeBase: SHA.base, head: SHA.head, maxBlobBytes: 5 });
  assert.match(big.error, /blob over/);
});

test('head moving during the fetch aborts as stale', async () => {
  const pr = makePr([modifiedFile('a.js')]);
  const st = { ...pr };
  let reads = 0;
  const client = fakeForgejo(st, { onRead: (p, s) => { if (p === '/pulls/7') { reads++; if (reads === 1) s.pr.head.sha = SHA.head2; } } });
  await assert.rejects(buildManifest({ client, pr: pr.pr }), StaleHeadError);
});

function pagedFetch(total, { shortAt = null, header = true } = {}) {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    const page = Number(new URL(url).searchParams.get('page'));
    const limit = Number(new URL(url).searchParams.get('limit'));
    let n = Math.max(0, Math.min(limit, total - (page - 1) * limit));
    if (shortAt === page) n = Math.max(0, n - 1);
    const items = Array.from({ length: n }, (_, i) => ({ filename: `f${(page - 1) * limit + i}` }));
    return new Response(JSON.stringify(items), { status: 200, headers: header ? { 'x-total-count': String(total) } : {} });
  };
  return { fetchImpl, seen };
}

test('pagination reads every page and checks the announced total', async () => {
  const { fetchImpl, seen } = pagedFetch(210);
  const c = makeClient({ api: 'http://x', repo: 'o/r', token: 't', fetchImpl });
  const items = await c.paged('/pulls/1/files', { expect: 210 });
  assert.equal(items.length, 210);
  assert.equal(seen.length, 5);
});

test('a short page or a count that disagrees with the PR fails the manifest', async () => {
  const c1 = makeClient({ api: 'http://x', repo: 'o/r', token: 't', fetchImpl: pagedFetch(120, { shortAt: 2 }).fetchImpl });
  await assert.rejects(c1.paged('/pulls/1/files'), /of 120 items/);
  const c2 = makeClient({ api: 'http://x', repo: 'o/r', token: 't', fetchImpl: pagedFetch(100).fetchImpl });
  await assert.rejects(c2.paged('/pulls/1/files', { expect: 101 }), /PR says 101/);
});

test('API reads retry transient errors a bounded number of times and never retry posts', async () => {
  let n = 0;
  const flaky = async () => { n++; return new Response('busy', { status: 503 }); };
  const c = makeClient({ api: 'http://x', repo: 'o/r', token: 't', fetchImpl: flaky, retries: 2 });
  await assert.rejects(c.json('/pulls/1'), /503/);
  assert.equal(n, 3);
  n = 0;
  await assert.rejects(c.post('/issues/1/comments', {}), /503/);
  assert.equal(n, 1);
});

test('git tab delimiters after spaced paths and final newline changes are handled', async () => {
  const raw = 'diff --git a/my file.txt b/my file.txt\nindex 1..2 100644\n--- a/my file.txt\t\n+++ b/my file.txt\t\n@@ -1 +1 @@\n-a\n+b\n';
  assert.ok(parseDiff(raw).get('my file.txt'));
  const f = { path: 'n.txt', oldPath: 'n.txt', status: 'modified' };
  const blobs = { [SHA.base]: 'a\nb', [SHA.head]: 'a\nb\n' };
  await rebuildFromBlobs(f, { fetchBlob: async (p, ref) => Buffer.from(blobs[ref]), mergeBase: SHA.base, head: SHA.head });
  assert.equal(f.hunks.length, 1);
  assert.match(f.hunks[0].lines.find((l) => l.t === '-').text, /no newline at end of file/);
});
