// Unified diff parsing, local line diff and line annotation.

// Undo git's C style path quoting ("a/caf\303\251.txt").
export function unquotePath(p) {
  if (!p.startsWith('"')) return p;
  const inner = p.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c !== '\\') { bytes.push(...Buffer.from(c, 'utf8')); continue; }
    const n = inner[++i];
    if (/[0-7]/.test(n)) { bytes.push(parseInt(inner.slice(i, i + 3), 8)); i += 2; continue; }
    bytes.push({ n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 }[n] ?? n.charCodeAt(0));
  }
  return Buffer.from(bytes).toString('utf8');
}

const stripPrefix = (p) => (p === '/dev/null' ? null : p.replace(/^[ab]\//, ''));

function headerPaths(line) {
  const rest = line.slice('diff --git '.length);
  const m = /^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|\S+)$/.exec(rest);
  if (m) return [stripPrefix(unquotePath(m[1])), stripPrefix(unquotePath(m[2]))];
  const half = rest.split(' b/');
  return [stripPrefix(half[0]), half.length > 1 ? half.slice(1).join(' b/') : null];
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

// Parses a raw `git diff` into per file entries keyed by new path (old path for deletions).
export function parseDiff(raw) {
  const files = new Map();
  let f = null, h = null, oldNo = 0, newNo = 0;
  const finish = () => { if (f) files.set(f.path, f); };
  for (const line of raw.split('\n')) {
    if (line.startsWith('diff --git ')) {
      finish();
      const [a, b] = headerPaths(line);
      f = { path: b ?? a, oldPath: a, status: 'modified', binary: false, hunks: [], additions: 0, deletions: 0, mode: null };
      h = null;
      continue;
    }
    if (!f) continue;
    if (!h) {
      if (line.startsWith('old mode ') || line.startsWith('new mode ')) f.mode = `${f.mode ? `${f.mode}, ` : ''}${line}`;
      if (line.startsWith('new file mode')) f.status = 'added';
      else if (line.startsWith('deleted file mode')) f.status = 'deleted';
      else if (line.startsWith('rename from ')) { f.oldPath = unquotePath(line.slice(12)); f.status = 'renamed'; }
      else if (line.startsWith('rename to ')) f.path = unquotePath(line.slice(10));
      else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) f.binary = true;
      else if (line.startsWith('--- ')) { const p = stripPrefix(unquotePath(line.slice(4).replace(/\t.*$/, ''))); if (p) f.oldPath = p; }
      else if (line.startsWith('+++ ')) {
        const p = stripPrefix(unquotePath(line.slice(4).replace(/\t.*$/, '')));
        if (p) f.path = p; else { f.path = f.oldPath; f.status = 'deleted'; }
      }
    }
    const m = HUNK.exec(line);
    if (m) {
      h = { oldStart: +m[1], oldLines: m[2] === undefined ? 1 : +m[2], newStart: +m[3], newLines: m[4] === undefined ? 1 : +m[4], header: m[5].trim(), lines: [] };
      oldNo = h.oldStart; newNo = h.newStart;
      f.hunks.push(h);
      continue;
    }
    if (!h) continue;
    const t = line[0];
    if (t === '+') { h.lines.push({ t, text: line.slice(1), old: null, new: newNo++ }); f.additions++; }
    else if (t === '-') { h.lines.push({ t, text: line.slice(1), old: oldNo++, new: null }); f.deletions++; }
    else if (t === ' ') h.lines.push({ t, text: line.slice(1), old: oldNo++, new: newNo++ });
    else if (line === '') { /* trailing newline of the raw diff */ }
  }
  finish();
  return files;
}

// Myers shortest edit script over lines, capped; past the cap it falls back to
// a full replacement, which is still a correct (larger) diff.
export function diffLines(a, b, maxD = 4000) {
  const n = a.length, m = b.length, max = n + m;
  const v = new Int32Array(2 * max + 2), trace = [];
  const off = max + 1;
  let found = false;
  const cap = Math.min(max, maxD, Math.floor(25_000_000 / (2 * max + 2)));
  outer: for (let d = 0; d <= cap; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) { found = true; break outer; }
    }
  }
  if (!found) return [...a.map((text) => ({ t: '-', text })), ...b.map((text) => ({ t: '+', text }))];
  const ops = [];
  let x = n, y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const vv = trace[d], k = x - y;
    const prevK = k === -d || (k !== d && vv[off + k - 1] < vv[off + k + 1]) ? k + 1 : k - 1;
    const px = vv[off + prevK], py = px - prevK;
    while (x > px && y > py) ops.push({ t: ' ', text: a[--x] }), y--;
    if (d > 0) { if (x === px) ops.push({ t: '+', text: b[--y] }); else ops.push({ t: '-', text: a[--x] }); }
  }
  return ops.reverse();
}

// Builds hunks with `context` lines around changes from an edit script.
export function hunksFromOps(ops, context = 3) {
  let oldNo = 1, newNo = 1;
  const lines = ops.map((o) => {
    const l = { t: o.t, text: o.text, old: o.t === '+' ? null : oldNo, new: o.t === '-' ? null : newNo };
    if (o.t !== '+') oldNo++;
    if (o.t !== '-') newNo++;
    return l;
  });
  const changes = lines.flatMap((l, i) => (l.t === ' ' ? [] : [i]));
  const groups = [];
  for (const i of changes) {
    const g = groups[groups.length - 1];
    if (g && i - g[1] <= 2 * context + 1) g[1] = i; else groups.push([i, i]);
  }
  return groups.map(([first, last]) => {
    const all = lines.slice(Math.max(0, first - context), Math.min(lines.length, last + context + 1));
    const oldLines = all.filter((l) => l.t !== '+').length, newLines = all.filter((l) => l.t !== '-').length;
    const firstOld = all.find((l) => l.old !== null)?.old ?? 0;
    const firstNew = all.find((l) => l.new !== null)?.new ?? 0;
    return { oldStart: oldLines ? firstOld : 0, oldLines, newStart: newLines ? firstNew : 0, newLines, header: '', lines: all };
  });
}

// A missing final newline is kept visible, so a change to it is a change.
export function splitText(s) {
  if (s === '') return [];
  const lines = s.replace(/\n$/, '').split('\n');
  if (!s.endsWith('\n')) lines[lines.length - 1] += ' (no newline at end of file)';
  return lines;
}

// One line of review text: new side lines cite L<n>, deleted lines cite D<n>.
export const annotateLine = (l) => (l.t === '-' ? `D${l.old}: -${l.text}` : `L${l.new}: ${l.t}${l.text}`);

export const hunkHeader = (h) => `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@${h.header ? ` ${h.header}` : ''}`;
