// Review units (a file, or a section of an oversized file) and the deterministic shard plan.
import { annotateLine, hunkHeader } from './diff.mjs';
import { estimateTokens, sha256, DEFAULTS } from './config.mjs';

const fileHeader = (f, part) =>
  `=== FILE ${f.path} (${f.status}${f.oldPath !== f.path ? `, from ${f.oldPath}` : ''}${f.mode ? `, ${f.mode}` : ''})${part}`;

function makeUnit(f, index, body, lines) {
  const id = `${f.path}#${index}`;
  return { id, path: f.path, oldPath: f.oldPath, status: f.status, index, body, lines };
}

// Splits one oversized hunk into windows that overlap by `overlap` lines. Every
// line keeps its real old and new numbers.
function windows(h, budget, overlap) {
  const out = [];
  const tokens = h.lines.map((l) => estimateTokens(annotateLine(l)) + 1);
  let start = 0;
  while (start < h.lines.length) {
    let end = start, sum = 0;
    while (end < h.lines.length && sum + tokens[end] <= budget) sum += tokens[end++];
    if (end === start) return { error: `line ${h.lines[start].new ?? h.lines[start].old} is longer than the unit budget` };
    out.push(h.lines.slice(start, end));
    if (end >= h.lines.length) break;
    start = Math.max(start + 1, end - overlap);
  }
  return { parts: out };
}

export function buildUnits(manifest, settings = DEFAULTS) {
  const units = [];
  const max = settings.unitMaxTokens, overlap = settings.hunkOverlapLines;
  for (const f of manifest.files) {
    if (f.skip || f.error) {
      units.push({ ...makeUnit(f, 1, [], []), skip: f.skip, failed: f.error, of: 1 });
      continue;
    }
    const blocks = f.hunks.map((h) => [hunkHeader(h), ...h.lines.map(annotateLine)].join('\n'));
    const whole = blocks.join('\n') || '(no content change)';
    const sections = [];
    let failed = null;
    if (estimateTokens(whole) + 60 <= max) sections.push({ text: whole, lines: f.hunks.flatMap((h) => h.lines) });
    else {
      let cur = null;
      const room = max - 60;
      for (let i = 0; i < f.hunks.length; i++) {
        const h = f.hunks[i], t = estimateTokens(blocks[i]) + 1;
        if (t <= room) {
          if (!cur || cur.tokens + t > room) sections.push((cur = { parts: [], lines: [], tokens: 0 }));
          cur.parts.push(blocks[i]); cur.lines.push(...h.lines); cur.tokens += t;
          continue;
        }
        cur = null;
        const w = windows(h, room - 20, overlap);
        if (w.error) { failed = w.error; break; }
        w.parts.forEach((ls, k) => sections.push({
          parts: [`${hunkHeader(h)} (part ${k + 1} of ${w.parts.length}${k ? `, repeats ${overlap} lines of the previous part` : ''})`, ...ls.map(annotateLine)],
          lines: ls, tokens: 0,
        }));
      }
      for (const s of sections) if (s.parts) s.text = s.parts.join('\n');
    }
    if (failed) { units.push({ ...makeUnit(f, 1, [], []), failed, of: 1 }); continue; }
    sections.forEach((s, k) => {
      const u = makeUnit(f, k + 1, null, s.lines);
      u.of = sections.length;
      u.text = `${fileHeader(f, sections.length > 1 ? ` section ${k + 1} of ${sections.length}` : '')}\n${s.text}`;
      u.tokens = estimateTokens(u.text);
      u.digest = sha256(`${f.path}\n${f.oldPath}\n${f.status}\n${u.text}`);
      u.newLines = new Set(s.lines.filter((l) => l.new !== null).map((l) => l.new));
      u.oldLines = new Set(s.lines.filter((l) => l.t === '-').map((l) => l.old));
      delete u.lines; delete u.body;
      units.push(u);
    });
  }
  for (const u of units) { delete u.lines; delete u.body; }
  return units.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.index - b.index));
}

export const reviewable = (units) => units.filter((u) => !u.skip && !u.failed);

// First fit in path order, so neighbouring files share a call and the plan is reproducible.
// maxUnits bounds the required output (one note per unit) as well as the input.
export function planShards(units, budget, maxUnits = DEFAULTS.maxUnitsPerShard) {
  const shards = [];
  let cur = null;
  const per = new Map();
  for (const u of units) { const t = per.get(u.path) || { tokens: 0, n: 0 }; t.tokens += u.tokens; t.n++; per.set(u.path, t); }
  let last = null;
  for (const u of units) {
    // A file that fits in one shard is never split, so a call can see all of it.
    const f = per.get(u.path), first = u.path !== last;
    last = u.path;
    const keep = first && f.tokens <= budget && f.n <= maxUnits && cur && (cur.tokens + f.tokens > budget || cur.unitIds.length + f.n > maxUnits);
    if (!cur || keep || cur.tokens + u.tokens > budget || cur.unitIds.length >= maxUnits) shards.push((cur = { unitIds: [], tokens: 0 }));
    cur.unitIds.push(u.id); cur.tokens += u.tokens;
  }
  return shards.map((s) => ({ ...s, id: sha256(s.unitIds.join('\n')).slice(0, 12) }));
}

export const unitKey = (u, ctx) => sha256([u.digest, ctx.provider, ctx.model, ctx.version, ctx.rulesDigest, ctx.mergeBase].join('|'));
export const synthesisKey = (keys, ctx) => sha256(['synthesis', ...[...keys].sort(), ctx.provider, ctx.model, ctx.version].join('|'));

export function buildPlan({ units, cache, ctx, settings = DEFAULTS }) {
  const rev = reviewable(units);
  const keys = new Map(rev.map((u) => [u.id, unitKey(u, ctx)]));
  const synthKey = synthesisKey(keys.values(), ctx);
  const budget = settings.shardBudgetTokens - settings.promptReserveTokens;
  const total = rev.reduce((s, u) => s + u.tokens, 0);
  const uncached = rev.filter((u) => !cache.has(keys.get(u.id)));
  const plan = { keys, synthKey, total, reviewable: rev.length, cached: rev.length - uncached.length, shards: [], synthesis: 'none', calls: 0 };
  if (rev.length === 0) return finish(plan, settings);
  if (uncached.length === 0 && cache.has(synthKey)) { plan.synthesis = 'cached'; return finish(plan, settings); }
  if (total <= budget && rev.length <= settings.maxUnitsPerShard) {
    plan.shards = planShards(rev, budget, settings.maxUnitsPerShard);
    plan.cached = 0;
    plan.synthesis = 'implied';
  } else {
    plan.shards = planShards(uncached, budget, settings.maxUnitsPerShard);
    plan.synthesis = cache.has(synthKey) ? 'cached' : 'needed';
  }
  return finish(plan, settings);
}

function finish(plan, settings) {
  plan.calls = plan.shards.length + (plan.synthesis === 'needed' ? 1 : 0);
  plan.overBudget = plan.calls > settings.maxCallsPerHead;
  plan.digest = sha256(JSON.stringify([plan.shards.map((s) => s.unitIds), plan.synthesis]));
  return plan;
}
