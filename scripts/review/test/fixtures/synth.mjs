// Synthetic PR fixtures and fakes. No network, no real code.

export const SHA = { base: 'b'.repeat(40), head: 'c'.repeat(40), head2: 'd'.repeat(40) };

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

// One file change as raw diff text plus its file list entry.
export function addedFile(path, lines) {
  const body = lines.map((l) => `+${l}`).join('\n');
  return {
    diff: `diff --git a/${path} b/${path}\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${body}`,
    api: { filename: path, status: 'added', additions: lines.length, deletions: 0 },
  };
}

export function modifiedFile(path, { start = 10, ctx = ['a', 'b', 'c'], removed = ['old'], added = ['new'] } = {}) {
  const hunk = [...ctx.map((l) => ` ${l}`), ...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`), ...ctx.map((l) => ` ${l}`)];
  const oldN = ctx.length * 2 + removed.length, newN = ctx.length * 2 + added.length;
  return {
    diff: `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n@@ -${start},${oldN} +${start},${newN} @@ fn ctx\n${hunk.join('\n')}`,
    api: { filename: path, status: 'changed', additions: added.length, deletions: removed.length },
    headLines: start + oldN + 20 + added.length - removed.length,
  };
}

export function deletedFile(path, lines) {
  return {
    diff: `diff --git a/${path} b/${path}\ndeleted file mode 100644\nindex 1111111..0000000\n--- a/${path}\n+++ /dev/null\n@@ -1,${lines.length} +0,0 @@\n${lines.map((l) => `-${l}`).join('\n')}`,
    api: { filename: path, status: 'deleted', additions: 0, deletions: lines.length },
  };
}

export function renamedFile(from, to) {
  return {
    diff: `diff --git a/${from} b/${to}\nsimilarity index 100%\nrename from ${from}\nrename to ${to}`,
    api: { filename: to, previous_filename: from, status: 'renamed', additions: 0, deletions: 0 },
  };
}

export function binaryFile(path) {
  return {
    diff: `diff --git a/${path} b/${path}\nnew file mode 100644\nindex 0000000..3333333\nBinary files /dev/null and b/${path} differ`,
    api: { filename: path, status: 'added', additions: 0, deletions: 0 },
  };
}

export const code = (prefix, n, r = rng(n)) => Array.from({ length: n }, (_, i) => `let ${prefix}_${i} = compute(${Math.floor(r() * 1e6)}); // ${'x'.repeat(Math.floor(r() * 30))}`);

export function makePr(changes, { number = 7, title = 'Feature', body = 'Adds things.', head = SHA.head } = {}) {
  const blobs = {};
  for (const c of changes) if (c.headLines) blobs[`${c.api.filename}@${head}`] = 'x\n'.repeat(c.headLines);
  return {
    blobs,
    pr: { number, title, body, draft: false, labels: [], head: { sha: head }, base: { sha: SHA.base }, merge_base: SHA.base, changed_files: changes.length },
    files: changes.map((c) => c.api),
    diff: `${changes.map((c) => c.diff).join('\n')}\n`,
  };
}

export const smallPr = (opts) => makePr([
  modifiedFile('src/app.js', { added: ['const a = 1;', 'const b = 2;'] }),
  addedFile('src/util.js', ['export const x = 1;', 'export const y = 2;']),
], opts);

// Shaped like the motivating case: 210 files, over 73,000 added lines, one
// giant single hunk file, and a defect on the last file's last lines.
export function bigPr({ defect = true } = {}) {
  const r = rng(194);
  const changes = [];
  changes.push(addedFile('crates/app/src/giant_hunk.rs', code('g', 9000, r)));
  for (let i = 0; i < 205; i++) {
    const n = 200 + Math.floor(r() * 500);
    const path = `crates/${['app', 'admin', 'core'][i % 3]}/src/mod_${String(i).padStart(3, '0')}.rs`;
    changes.push(addedFile(path, code(`v${i}`, n, r)));
  }
  changes.push(addedFile('migrations/0099_ledger.sql', Array.from({ length: 300 }, (_, i) => `INSERT INTO ledger VALUES (${i});`)));
  changes.push(addedFile('Cargo.lock', Array.from({ length: 400 }, (_, i) => `name = "dep${i}"`)));
  changes.push(binaryFile('docs/diagram.png'));
  const last = code('z', 600, r);
  if (defect) last[598] = 'let refund = amount * 2; // HIGH_DEFECT double refund';
  changes.push(addedFile('zz/payments/refund.rs', last));
  return makePr(changes, { number: 194, title: 'Big stack' });
}

// Under the diff limit but several shards at a small budget: 60 files of 70
// lines, with a defect near the end of the last file.
export function midPr({ defect = true } = {}) {
  const r = rng(60);
  const changes = [];
  for (let i = 0; i < 59; i++) changes.push(addedFile(`src/part_${String(i).padStart(2, '0')}.rs`, code(`p${i}`, 70, r)));
  const last = code('z', 70, r);
  if (defect) last[68] = 'let refund = amount * 2; // HIGH_DEFECT double refund';
  changes.push(addedFile('zz/payments/refund.rs', last));
  return makePr(changes, { number: 60, title: 'Medium stack' });
}

// In memory Forgejo. `actor` is the login that posts.
export function fakeForgejo(state, { actor = 'claude-reviewer', onRead = () => {} } = {}) {
  state.reviews ??= []; state.comments ??= []; state.blobs ??= {}; state.nextId ??= 1;
  const n = state.pr.number;
  const route = (path) => path.split('?')[0];
  return {
    repo: 'WxAlerts/test',
    as: (login) => fakeForgejo(state, { actor: login, onRead }),
    async json(path) {
      onRead(path, state);
      const p = route(path);
      if (p === `/pulls/${n}`) return structuredClone(state.pr);
      const m = /^\/pulls\/\d+\/reviews\/(\d+)\/comments$/.exec(p);
      if (m) return state.reviews.find((x) => x.id === Number(m[1]))?.inline || [];
      throw new Error(`fake: no route ${path}`);
    },
    async text(path) { onRead(path, state); if (route(path) === `/pulls/${n}.diff`) return state.diff; throw new Error(`fake: no route ${path}`); },
    async bytes(path) {
      const m = /^\/raw\/(.+)\?ref=([0-9a-f]+)$/.exec(path);
      const key = m && `${decodeURIComponent(m[1])}@${m[2]}`;
      if (key && key in state.blobs) return Buffer.from(state.blobs[key]);
      throw new Error(`fake: no blob ${path}`);
    },
    async paged(path, { expect } = {}) {
      const p = route(path);
      let items;
      if (p === `/pulls/${n}/files`) items = state.files;
      else if (p === `/pulls/${n}/reviews`) items = state.reviews;
      else if (p === `/issues/${n}/comments`) items = state.comments;
      else throw new Error(`fake: no route ${path}`);
      if (expect !== undefined && items.length !== expect) throw new Error(`got ${items.length}, PR says ${expect}`);
      return structuredClone(items);
    },
    async post(path, body) {
      const id = state.nextId++;
      if (path === `/pulls/${n}/reviews`) {
        state.reviews.push({ id, user: { login: actor }, body: body.body, commit_id: body.commit_id, inline: (body.comments || []).map((c) => ({ ...c })) });
      } else if (path === `/issues/${n}/comments`) {
        state.comments.push({ id, user: { login: actor }, body: body.body, created_at: new Date().toISOString() });
      } else throw new Error(`fake: cannot post ${path}`);
      return { id };
    },
  };
}

// Deterministic mock model: covers every unit it is shown and reports a high
// on any line containing HIGH_DEFECT. `fail(prompt)` can force errors.
export function mockModel({ fail = () => null, extra = () => ({}) } = {}) {
  const calls = [];
  const fn = async ({ user }) => {
    calls.push(user);
    const forced = fail(user, calls.length);
    if (forced) throw forced;
    const ids = [...user.matchAll(/^\[unit (U\d+)\]$/gm)].map((m) => m[1]);
    const findings = [];
    let file = null;
    for (const line of user.split('\n')) {
      const fm = /^=== FILE (\S+) /.exec(line);
      if (fm) file = fm[1];
      const lm = /^L(\d+): .*HIGH_DEFECT/.exec(line);
      if (lm && file) findings.push({ path: file, line: Number(lm[1]), side: 'new', severity: 'high', title: 'Refund doubles the amount', body: 'Refund multiplies by two. Use the original amount.' });
    }
    const synth = user.startsWith('Cross file pass');
    return { summary: 'Reviewed.', findings: synth ? [] : findings, notes: synth ? [] : ids.map((unit) => ({ unit, note: 'none' })), resolved: [], ...extra(user) };
  };
  fn.calls = calls;
  return fn;
}
