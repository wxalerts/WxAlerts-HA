// Formats and posts provider reviews and the gate summary.
import { sha256 } from './config.mjs';
import { encodeBlock } from './coverage.mjs';

const short = (s) => String(s || '').slice(0, 8);
// Paths, unit ids and error text can come from the PR: no HTML, mentions or code fences.
export const esc = (s) => String(s ?? '').replace(/[<>&@`\r\n]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '@': '&#64;', '`': "'", '\r': ' ', '\n': ' ' }[c]));
const TAG = { high: 'HIGH', medium: 'MEDIUM', low: 'LOW' };
const LIST_MAX = 25;

export const marker = (f) => `<!-- cr:${sha256(`${f.path}|${String(f.title).toLowerCase().replace(/\W+/g, '')}`).slice(0, 16)} -->`;

export function seenMarkers(comments) {
  const seen = new Set();
  for (const c of comments) for (const m of String(c.body || '').matchAll(/<!-- cr:[0-9a-f]{16} -->/g)) seen.add(m[0]);
  return seen;
}

const findingText = (f) => `**${TAG[f.severity]}: ${f.title}**\n\n${f.body}\n\n${marker(f)}`;

// Inline comments only for verified locations not already posted by this bot.
export function inlineComments(findings, seen) {
  const out = [], flat = [];
  for (const f of findings) {
    if (seen.has(marker(f))) continue;
    if (f.verified) out.push({ path: f.path, ...(f.side === 'old' ? { old_position: f.line } : { new_position: f.line }), body: findingText(f) });
    else flat.push(`- ${esc(f.path)}:${f.line} (location not in the reviewed diff) ${findingText(f)}`);
  }
  return { comments: out, flat };
}

const label = (provider, model) => (provider === 'codex' ? `Codex${model ? ` (${model})` : ''}` : `Claude (${model})`);

export function providerBody({ provider, model, manifest, plan, counts, summaries, flat, record }) {
  const lines = [
    `${label(provider, model)} review at \`${short(manifest.head)}\` (merge base \`${short(manifest.mergeBase)}\`).`,
    `Units: ${counts.ok} of ${counts.required} reviewed (${counts.cached} from cache), ${counts.failed} not reviewed, ${counts.skipped} skipped by policy. Model calls: ${counts.calls} (plan estimate ${plan.calls}).`,
    `Findings: ${counts.high} high, ${counts.medium} medium, ${counts.low} low. The verdict is in the Review gate summary.`,
  ];
  if (summaries.length) lines.push('', ...summaries.slice(0, 6).map((s) => `> ${s.replace(/\n+/g, ' ')}`));
  if (flat.length) lines.push('', ...flat);
  lines.push('', encodeBlock('provider', record));
  return lines.join('\n');
}

export async function postProviderReview(client, prNumber, { head, body, comments }) {
  const payload = { commit_id: head, event: 'COMMENT', body };
  try {
    return await client.post(`/pulls/${prNumber}/reviews`, { ...payload, comments });
  } catch (e) {
    console.warn(`inline comments rejected (${e.message}); posting them in the review body`);
    const flat = comments.map((c) => `- ${esc(c.path)}:${c.new_position ?? c.old_position} ${c.body}`).join('\n\n');
    const [visible, block] = [body.slice(0, body.lastIndexOf('<!-- wxr-review')), body.slice(body.lastIndexOf('<!-- wxr-review'))];
    return client.post(`/pulls/${prNumber}/reviews`, { ...payload, body: `${visible}${flat}\n\n${block}` });
  }
}

const HEAD = {
  clean: 'CLEAN', blocked: 'BLOCKED', split: 'SPLIT REQUIRED (blocks merge, not reviewed)', incomplete: 'INCOMPLETE (blocks merge)',
  override: 'OVERRIDE by a maintainer (coverage is not complete)', 'not-reviewed': 'NOT REVIEWED (draft or WIP)',
};

const cap = (items, fmt) => [...items.slice(0, LIST_MAX).map(fmt), ...(items.length > LIST_MAX ? [`- and ${items.length - LIST_MAX} more (see the coverage manifest in the job log)`] : [])];

export function gateBody({ decision, coverage, manifest, labelIgnored, ignoredOverrides = [], ingested = [] }) {
  const d = decision, c = coverage?.counts;
  const out = [`**Review gate: ${HEAD[d.verdict]}** at \`${short(manifest.head)}\` (merge base \`${short(manifest.mergeBase)}\`, reviewer ${coverage?.reviewer || ''}).`];
  if (c) {
    out.push('', `Coverage: ${c.covered} of ${c.required} required units (${c.percent}%) across ${c.files} files; ${c.skipped} skipped by policy; cross file pass: ${d.synthesis?.status || 'n/a'}${d.synthesis?.by?.length ? ` (${d.synthesis.by.join(', ')})` : ''}.`);
    out.push(`Providers: ${Object.entries(d.providers).map(([p, s]) => `${p} ${s.status}${s.reason ? ` (${esc(s.reason)})` : ''}${s.calls !== undefined ? `, ${s.calls} calls` : ''}`).join('; ')}.`);
  }
  if (d.reasons.length) out.push('', 'Why:', ...d.reasons.map((r) => `- ${esc(r)}`));
  const pol = coverage?.policy;
  if (pol && d.verdict === 'split') out.push('', `Reviewable diff: ${pol.diffChars} characters (limit ${pol.diffLimit}, after the skip policy). No model was called. Split the change into PRs under the limit. Largest files:`, ...pol.largest.map((f) => `- ${esc(f.path)}: ${f.chars} characters`));
  const lines = (f) => `${f.approx ? 'at least ' : ''}${f.newLines}`;
  const grow = (f) => `${esc(f.path)}: ${f.oldLines > 0 ? `${f.oldLines} to ` : ''}${lines(f)} lines, ${f.why}`;
  if (pol?.oversized.length) out.push('', `Over ${pol.fileLines.limit} lines (blocking; move code into helper files):`, ...cap(pol.oversized, (f) => `- ${grow(f)}`));
  if (pol?.debt.length) out.push('', `Already over ${pol.fileLines.limit} lines, not grown by this PR (not blocking):`, ...cap(pol.debt, (f) => `- ${esc(f.path)}: ${lines(f)} lines`));
  if (pol?.exempt.length) out.push('', 'Exempt from the file length limit:', ...cap(pol.exempt, (f) => `- ${esc(f.path)}: ${f.reason}`));
  if (d.ledger.open.length) out.push('', 'Open high findings (fix and push, or a maintainer records `/review-disposition <id> fixed|false-positive <reason>`):', ...cap(d.ledger.open, (e) => `- ${e.id} ${esc(e.path)}:${e.line} ${e.title} (${e.providers.join(', ')}, since \`${short(e.firstHead)}\`${e.verified ? '' : ', location not verified'})`));
  const closed = d.ledger.entries.filter((e) => e.status !== 'open' && e.disposition?.at === manifest.head);
  if (closed.length) out.push('', 'Closed at this head:', ...closed.map((e) => `- ${e.id} ${e.disposition.kind} by ${esc(e.disposition.by)}: ${esc(e.disposition.reason)}`));
  const counts = { high: 0, medium: 0, low: 0 };
  for (const f of d.findings) counts[f.severity]++;
  if (d.findings.length) out.push('', `Findings at this head: ${counts.high} high, ${counts.medium} medium, ${counts.low} low (inline on the provider reviews).`);
  const uncovered = coverage ? coverage.units.filter((u) => u.status === 'uncovered' || u.status === 'failed') : [];
  if (uncovered.length) out.push('', 'Not covered:', ...cap(uncovered, (u) => `- ${esc(u.id)}: ${esc(u.reason)}`));
  const skipped = coverage ? coverage.units.filter((u) => u.status === 'skipped') : [];
  if (skipped.length) out.push('', 'Skipped by policy:', ...cap(skipped, (u) => `- ${esc(u.id)}: ${esc(u.reason)}`));
  if (d.override && d.verdict === 'override') out.push('', `Override by ${esc(d.override.by)} for exactly \`${d.override.sha}\`, expires ${esc(d.override.expires)}: ${esc(d.override.reason)}. Underlying verdict: ${d.underlying}.`);
  for (const o of ignoredOverrides) out.push(`- Override comment ${o.comment} ignored: ${o.invalid}.`);
  if (labelIgnored) out.push('', 'The `review-override` label is no longer honored because it is not bound to a commit. A maintainer can comment `/review-override <full head sha> expires <ISO time> reason: <text>` and re-run this job.');
  if (d.verdict === 'incomplete') out.push('', 'Next step: re-run the review job (cached units are not re-reviewed). If a unit keeps failing, see Dev-Claude-PR-Reviewer.');
  out.push('', encodeBlock('gate', { head: manifest.head, mergeBase: manifest.mergeBase, verdict: d.verdict, ledger: d.ledger.entries, ingested, coverage }));
  return out.join('\n');
}
