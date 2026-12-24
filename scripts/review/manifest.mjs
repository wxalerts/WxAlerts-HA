// Changed file manifest for one exact base and head, with per file diffs that
// are checked against the server's own counts and rebuilt from blobs if needed.
import { parseDiff, diffLines, hunksFromOps, splitText } from './diff.mjs';
import { skipReason, sha256, DEFAULTS } from './config.mjs';

export class StaleHeadError extends Error {}

const STATUS = { added: 'added', deleted: 'deleted', removed: 'deleted', renamed: 'renamed', copied: 'copied', changed: 'modified', modified: 'modified' };

// Pure: lines up the paged file list with the parsed raw diff.
export function reconcile(apiFiles, parsed) {
  const files = [], problems = [];
  const seen = new Set();
  for (const f of apiFiles) {
    const path = f.filename;
    if (seen.has(path)) { problems.push(`duplicate path in file list: ${path}`); continue; }
    seen.add(path);
    const status = STATUS[f.status] || 'modified';
    const entry = {
      path, oldPath: f.previous_filename || path, status,
      additions: f.additions ?? 0, deletions: f.deletions ?? 0,
      skip: skipReason(path), source: null, error: null, needsBlobs: null, hunks: [],
    };
    const p = parsed.get(path);
    if (entry.skip) { /* recorded with its reason, no content needed */ }
    else if (!p) entry.needsBlobs = 'missing from the raw diff';
    else if (p.binary) {
      entry.needsBlobs = 'git reports binary content in a file with no known binary extension';
    } else if (p.additions !== entry.additions || p.deletions !== entry.deletions) {
      entry.needsBlobs = `raw diff has +${p.additions}/-${p.deletions}, file list says +${entry.additions}/-${entry.deletions}`;
    } else { entry.hunks = p.hunks; entry.source = 'diff'; entry.mode = p.mode; }
    files.push(entry);
  }
  for (const path of parsed.keys()) if (!seen.has(path)) problems.push(`raw diff has a file the file list does not: ${path}`);
  return { files, problems };
}

const looksBinary = (buf) => buf.subarray(0, 8000).includes(0);

export async function rebuildFromBlobs(entry, { fetchBlob, mergeBase, head, maxBlobBytes = DEFAULTS.maxBlobBytes }) {
  try {
    const oldBuf = entry.status === 'added' ? Buffer.alloc(0) : await fetchBlob(entry.oldPath, mergeBase);
    const newBuf = entry.status === 'deleted' ? Buffer.alloc(0) : await fetchBlob(entry.path, head);
    if (oldBuf.length > maxBlobBytes || newBuf.length > maxBlobBytes) {
      entry.error = `blob over ${maxBlobBytes} bytes, cannot be reviewed`;
      return entry;
    }
    if (looksBinary(oldBuf) || looksBinary(newBuf)) {
      entry.error = 'contains NUL bytes and has no known binary extension: not reviewable as text';
      return entry;
    }
    const ops = diffLines(splitText(oldBuf.toString('utf8')), splitText(newBuf.toString('utf8')));
    entry.hunks = hunksFromOps(ops);
    entry.source = 'blobs';
  } catch (e) {
    entry.error = `could not rebuild from blobs: ${e.message}`;
  }
  return entry;
}

export function manifestDigest(m) {
  return sha256(JSON.stringify({
    head: m.head, mergeBase: m.mergeBase,
    files: m.files.map((f) => [f.path, f.oldPath, f.status, f.skip, f.error, sha256(JSON.stringify(f.hunks))]),
    problems: m.problems,
  }));
}

// Same head and merge base as when the review started, or why not. The diff is
// defined by those two, so an unrelated move of the base branch is not stale.
export function movedFrom(m, pr) {
  if (pr.head.sha !== m.head) return `head moved from ${m.head} to ${pr.head.sha}`;
  if ((pr.merge_base || null) !== m.mergeBase) return 'merge base changed';
  return null;
}

const rawPath = (p) => p.split('/').map(encodeURIComponent).join('/');

export const blobFetcher = (client) => (path, ref) => client.bytes(`/raw/${rawPath(path)}?ref=${ref}`);

export async function buildManifest({ client, pr, settings = DEFAULTS }) {
  const head = pr.head.sha, base = pr.base.sha, mergeBase = pr.merge_base || null;
  const apiFiles = await client.paged(`/pulls/${pr.number}/files`, { expect: pr.changed_files ?? undefined });
  const raw = await client.text(`/pulls/${pr.number}.diff`);
  const again = await client.json(`/pulls/${pr.number}`);
  const moved = movedFrom({ head, base, mergeBase }, again);
  if (moved) throw new StaleHeadError(`${moved} during the fetch`);
  const { files, problems } = reconcile(apiFiles, parseDiff(raw));
  if (!mergeBase) problems.push('the server did not report a merge base');
  const fetchBlob = blobFetcher(client);
  for (const f of files) {
    if (f.needsBlobs && !mergeBase && f.status !== 'added') f.error = 'cannot rebuild: merge base unknown';
    else if (f.needsBlobs) await rebuildFromBlobs(f, { fetchBlob, mergeBase, head, maxBlobBytes: settings.maxBlobBytes });
  }
  const m = { repo: client.repo, pr: pr.number, base, mergeBase, head, files, problems };
  m.digest = manifestDigest(m);
  return m;
}
