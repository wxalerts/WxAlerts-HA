// The gate decision. Pure: every input is already fetched and trusted by login.
import { reconcileLedger, fileDigests } from './ledger.mjs';
import { REVIEWER_VERSION } from './config.mjs';

export const PROVIDERS = ['claude', 'codex'];

// Data counts only for this exact head, base, merge base, reviewer version and repo rules.
export function accept(block, manifest, rulesDigest) {
  if (!block) return 'no review data for this head';
  if (block.head !== manifest.head) return `data is for head ${String(block.head).slice(0, 8)}`;
  if (block.mergeBase !== manifest.mergeBase) return 'data is for a different merge base';
  if (block.reviewer !== REVIEWER_VERSION) return `data is from reviewer ${block.reviewer}`;
  if (rulesDigest && block.rules !== rulesDigest) return 'data was reviewed under different repo rules';
  return null;
}

// blocks: { claude, codex } trusted provider blocks for this head (one, a list, or null);
// every one counts, so a later run cannot drop a high an earlier run reported.
// carried: highs from earlier heads' blocks no gate has recorded yet.
// outcomes: job outputs, used only to explain a missing block.
// policy: the size rules (policy.mjs); over the diff limit means split, and a
// file over the length limit blocks like a high.
export function decide({ manifest, units, blocks, outcomes = {}, priorLedger = [], dispositions = [], override = null, draft = false, carried = [], policy = null, rulesDigest = null }) {
  const head = manifest.head;
  if (draft) return { verdict: 'not-reviewed', pass: false, reasons: ['draft or WIP: not reviewed; remove the WIP prefix to start the review'], unitStatus: new Map(), findings: [], ledger: { entries: priorLedger, open: priorLedger.filter((e) => e.status === 'open'), added: [] }, providers: {}, synthesis: null };

  const providers = {}, accepted = {};
  for (const p of PROVIDERS) {
    const list = [blocks[p] || []].flat();
    const ok = list.filter((b) => !accept(b, manifest, rulesDigest));
    if (!ok.length) {
      const why = accept(list[0], manifest, rulesDigest);
      providers[p] = { status: 'unavailable', reason: outcomes[p] && outcomes[p] !== 'reviewed' ? `${outcomes[p]}; ${why}` : why };
    } else {
      accepted[p] = ok;
      providers[p] = { status: 'reviewed', model: ok[0].model || 'default', calls: ok.reduce((s, b) => s + (b.calls || 0), 0), runs: ok.length };
    }
  }

  const reasons = [];
  // A provider that found a high but could not post it blocks the head.
  for (const p of PROVIDERS) if (outcomes[p] === 'unposted-high') reasons.push(`${p} found a high finding but could not post it`);
  const unposted = PROVIDERS.some((p) => outcomes[p] === 'unposted-high');
  if (!Object.keys(accepted).length) reasons.push('both providers unavailable');
  for (const p of manifest.problems) reasons.push(`manifest: ${p}`);

  const unitStatus = new Map();
  const findings = [], seen = new Set();
  const add = (f) => {
    const k = `${f.provider}|${f.path}|${f.line}|${f.side}|${f.severity}|${f.title}`;
    if (!seen.has(k)) { seen.add(k); findings.push(f); }
  };
  const runs = Object.entries(accepted).flatMap(([p, list]) => list.map((b) => [p, b]));
  const required = units.filter((u) => !u.skip);
  for (const u of required) {
    const by = [];
    let reason = u.failed || null;
    for (const [p, b] of runs) {
      const r = b.units?.[u.id];
      if (!r) continue;
      // Findings count even when the unit is not covered or its content digest differs.
      for (const f of r.findings || []) add({ ...f, provider: p, unit: u.id });
      if (r.digest !== u.digest) { reason = reason || `${p}: reviewed content differs`; continue; }
      if (r.status === 'ok' && !u.failed) { if (!by.includes(p)) by.push(p); } else reason = reason || `${p}: ${r.error || r.status}`;
    }
    unitStatus.set(u.id, { covered: by.length > 0, by, reason: by.length ? null : reason || 'not reviewed by any provider' });
  }
  const uncovered = required.filter((u) => !unitStatus.get(u.id).covered);
  if (uncovered.length) reasons.push(`${uncovered.length} of ${required.length} required units not covered`);

  const needSynth = required.some((u) => !u.failed);
  let synthesis = needSynth ? { status: 'missing', by: [] } : { status: 'not needed', by: [] };
  if (needSynth) {
    const ids = required.map((u) => u.id);
    for (const [p, b] of runs) {
      const s = b.synthesis;
      for (const f of s?.findings || []) add({ ...f, provider: p, unit: 'synthesis' });
      if (!s || !['ok', 'implied'].includes(s.status)) continue;
      const have = new Set(s.units || []);
      if (!ids.every((id) => have.has(id))) continue;
      synthesis = { status: 'complete', by: synthesis.by.includes(p) ? synthesis.by : [...synthesis.by, p] };
    }
    if (synthesis.status !== 'complete') reasons.push('cross file pass not complete');
  }

  const highs = [...findings.filter((f) => f.severity === 'high'), ...carried];
  const resolutions = runs.flatMap(([p, b]) => (b.resolved || []).map((r) => ({ ...r, provider: p })));
  const ledger = reconcileLedger({ prior: priorLedger, highs, resolutions, dispositions, head, digests: fileDigests(units), statuses: new Map(manifest.files.map((f) => [f.path, f.status])), renames: new Map(manifest.files.filter((f) => f.oldPath && f.oldPath !== f.path).map((f) => [f.oldPath, f.path])) });
  if (ledger.open.length) reasons.unshift(`${ledger.open.length} open high finding${ledger.open.length > 1 ? 's' : ''}`);

  const split = Boolean(policy?.size.over);
  const oversized = policy?.files.blocking.length || 0;
  const rules = [];
  if (split) rules.push(`reviewable diff is ${policy.size.chars} characters, over the ${policy.size.limit} limit: split this PR into smaller PRs`);
  if (oversized) rules.push(`${oversized} file${oversized > 1 ? 's' : ''} over ${policy.files.limits.limit} lines: move code into helper files`);
  // A split verdict is the only next step; coverage gaps follow from not reviewing.
  reasons.splice(0, split ? reasons.length : 0, ...rules);
  const complete = !uncovered.length && synthesis.status !== 'missing' && !manifest.problems.length && Object.keys(accepted).length > 0;
  let verdict = split ? 'split' : ledger.open.length || oversized || unposted ? 'blocked' : complete ? 'clean' : 'incomplete';
  let pass = verdict === 'clean';
  let underlying = null;
  // The split verdict is never overridable: the author must split the PR.
  if (override && !pass && verdict !== 'split') { underlying = verdict; verdict = 'override'; pass = true; }
  return { verdict, underlying, pass, reasons, unitStatus, findings, ledger, providers, synthesis, override };
}
