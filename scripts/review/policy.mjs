// Deterministic size rules, decided before any model call: the reviewable
// diff must fit MAX_DIFF_CHARS, and file length follows FILE_LINES.
import { MAX_DIFF_CHARS, FILE_LINES, sizeExemptReason } from './config.mjs';
import { hunkHeader } from './diff.mjs';

// Characters of hunk text per file, as git prints it, for files the skip policy keeps.
export function fileDiffChars(f) {
  let n = 0;
  for (const h of f.hunks) {
    n += hunkHeader(h).length + 1;
    for (const l of h.lines) n += l.text.length + 2;
  }
  return n;
}

export function diffSize(manifest) {
  const files = manifest.files.filter((f) => !f.skip).map((f) => ({ path: f.path, chars: fileDiffChars(f) }));
  const chars = files.reduce((s, f) => s + f.chars, 0);
  const largest = [...files].sort((a, b) => b.chars - a.chars || (a.path < b.path ? -1 : 1)).slice(0, 10);
  return { chars, limit: MAX_DIFF_CHARS, over: chars > MAX_DIFF_CHARS, largest };
}

export const countLines = (buf) => {
  const s = buf.toString('utf8');
  if (!s.length) return 0;
  return s.split('\n').length - (s.endsWith('\n') ? 1 : 0);
};

function maxNewLine(f) {
  let m = 0;
  for (const h of f.hunks) for (const l of h.lines) if (l.new !== null && l.new > m) m = l.new;
  return m;
}

// Pure: one file's class from its head line count and the PR's net growth.
// block: added over the limit, or grown while the result is over it. debt: over, not grown.
export function classify({ status, newLines, delta }) {
  const oldLines = status === 'added' ? 0 : newLines - delta;
  const { limit } = FILE_LINES;
  if (newLines <= limit) return { kind: 'ok', oldLines };
  if (status === 'added') return { kind: 'block', why: `new file over ${limit} lines`, oldLines };
  if (delta > 0) return { kind: 'block', why: oldLines <= limit ? `grows past ${limit} lines` : `already over ${limit} lines and grows`, oldLines };
  return { kind: 'debt', why: `over ${limit} lines, not grown by this PR`, oldLines };
}

// Head line counts come from the hunks when they prove the answer, otherwise
// from the head blob. A count that cannot be read is a manifest problem.
export async function fileSizes(manifest, fetchBlob) {
  const blocking = [], debt = [], exempt = [], problems = [];
  for (const f of manifest.files) {
    if (f.skip || f.error || f.status === 'deleted') continue;
    const reason = sizeExemptReason(f.path);
    if (reason) { exempt.push({ path: f.path, reason }); continue; }
    const delta = f.additions - f.deletions;
    const atLeast = maxNewLine(f);
    let newLines = f.status === 'added' ? f.additions : null, approx = false;
    if (newLines === null && !(atLeast > FILE_LINES.limit && delta > 0)) {
      try { newLines = countLines(await fetchBlob(f.path, manifest.head)); } catch (e) {
        if (atLeast > FILE_LINES.limit) { newLines = atLeast; approx = true; } else { problems.push(`could not count the lines of ${f.path}: ${e.message}`); continue; }
      }
    }
    if (newLines === null) { newLines = atLeast; approx = true; }
    const c = classify({ status: f.status, newLines, delta });
    const rec = { path: f.path, oldLines: c.oldLines, newLines, approx, why: c.why };
    if (c.kind === 'block') blocking.push(rec);
    else if (c.kind === 'debt') debt.push(rec);
  }
  return { limits: FILE_LINES, blocking, debt, exempt, problems };
}

export async function checkPolicy(manifest, fetchBlob) {
  const size = diffSize(manifest);
  const files = await fileSizes(manifest, fetchBlob);
  return { size, files, blocked: size.over || files.blocking.length > 0 };
}
