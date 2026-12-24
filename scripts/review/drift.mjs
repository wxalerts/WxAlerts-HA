// Engine drift check. `node scripts/review/drift.mjs` verifies this copy against
// SHA256SUMS; `--write` regenerates it (canonical repo only); `--repo Org/Name`
// compares another repo's default branch over the API (needs FORGEJO_TOKEN).
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const hash = (buf) => createHash('sha256').update(buf).digest('hex');

export function engineFiles(dir = root) {
  const mods = readdirSync(join(dir, 'scripts/review')).filter((f) => f.endsWith('.mjs') || f === 'VERSION').sort();
  return ['scripts/pr-review.mjs', ...mods.map((f) => `scripts/review/${f}`)];
}

export const parseSums = (text) => new Map(text.trim().split('\n').filter(Boolean).map((l) => { const [h, p] = l.split(/\s+/); return [p, h]; }));

export function compare(sums, read) {
  const problems = [];
  for (const [path, want] of sums) {
    const buf = read(path);
    if (buf === null) problems.push(`${path}: missing`);
    else if (hash(buf) !== want) problems.push(`${path}: differs`);
  }
  return problems;
}

async function main(argv) {
  const sumsPath = join(root, 'scripts/review/SHA256SUMS');
  if (argv.includes('--write')) {
    const lines = engineFiles().map((p) => `${hash(readFileSync(join(root, p)))}  ${p}`);
    writeFileSync(sumsPath, `${lines.join('\n')}\n`);
    console.log(`wrote ${lines.length} sums`);
    return 0;
  }
  const sums = parseSums(readFileSync(sumsPath, 'utf8'));
  const i = argv.indexOf('--repo');
  let problems;
  if (i >= 0) {
    const repo = argv[i + 1], api = process.env.FORGEJO_API || 'https://git.thechance.family/api/v1';
    const h = { Authorization: `token ${process.env.FORGEJO_TOKEN}` };
    const meta = await (await fetch(`${api}/repos/${repo}`, { headers: h })).json();
    const bufs = new Map();
    for (const p of sums.keys()) {
      const r = await fetch(`${api}/repos/${repo}/raw/${p}?ref=${meta.default_branch}`, { headers: h });
      bufs.set(p, r.ok ? Buffer.from(await r.arrayBuffer()) : null);
    }
    problems = compare(sums, (p) => bufs.get(p));
  } else {
    problems = compare(sums, (p) => { try { return readFileSync(join(root, p)); } catch { return null; } });
    const extra = engineFiles().filter((p) => !sums.has(p));
    problems.push(...extra.map((p) => `${p}: not in SHA256SUMS`));
  }
  console.log(problems.length ? problems.join('\n') : 'engine matches SHA256SUMS');
  return problems.length ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
