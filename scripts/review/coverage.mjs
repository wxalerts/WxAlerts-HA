// Coverage manifest and the hidden data blocks the reviewer keeps on the PR.
// Blocks are only trusted from the reviewer's own bot login.
import { gzipSync, gunzipSync } from 'node:zlib';
import { REVIEWER_VERSION } from './config.mjs';

const MARK = 'wxr-review';

export function encodeBlock(kind, data) {
  const b64 = gzipSync(Buffer.from(JSON.stringify({ kind, ...data }))).toString('base64');
  return `<!-- ${MARK}:${kind}:${b64} -->`;
}

// Only the block that ends the body counts: the reviewer always appends its
// own block last, so text quoted earlier in the body can never stand in for it.
export function decodeBlocks(body, kind) {
  const m = new RegExp(`<!-- ${MARK}:${kind}:([A-Za-z0-9+/=]+) -->\\s*$`).exec(String(body || ''));
  if (!m) return [];
  try {
    const d = JSON.parse(gunzipSync(Buffer.from(m[1], 'base64'), { maxOutputLength: 32 * 1024 * 1024 }).toString('utf8'));
    return d && d.kind === kind ? [d] : [];
  } catch { return []; }
}

// items: reviews or comments ({ user: { login }, body, id }). Newest last in, newest first out.
export function trustedBlocks(items, login, kind) {
  return items
    .filter((it) => it.user?.login === login)
    .flatMap((it) => decodeBlocks(it.body, kind).map((d) => ({ ...d, _id: it.id })))
    .sort((a, b) => b._id - a._id);
}

// Validated unit results this provider stored on the PR, by cache key.
export function cacheFrom(blocks) {
  const cache = new Map();
  for (const b of [...blocks].reverse()) {
    if (b.reviewer !== REVIEWER_VERSION) continue;
    for (const [key, v] of Object.entries(b.cache || {})) cache.set(key, v);
  }
  return cache;
}

// Per unit record of one provider run, written into its review block.
export function providerRecord({ provider, model, manifest, plan, results, synthesis, calls, notes, rulesDigest, files = {} }) {
  const units = {};
  for (const [id, r] of results) units[id] = r;
  const cache = {};
  for (const r of results.values()) if (r.status === 'ok') cache[r.key] = { findings: r.findings, note: r.note };
  if (synthesis && (synthesis.status === 'ok' || synthesis.status === 'implied') && synthesis.complete) {
    cache[plan.synthKey] = { synthesis: true, status: synthesis.status, findings: synthesis.findings };
  }
  return {
    reviewer: REVIEWER_VERSION, rules: rulesDigest, provider, model, repo: manifest.repo, pr: manifest.pr,
    base: manifest.base, mergeBase: manifest.mergeBase, head: manifest.head, manifest: manifest.digest,
    plan: { digest: plan.digest, shards: plan.shards.length, synthesis: plan.synthesis, calls: plan.calls, estimate: plan.calls, overBudget: plan.overBudget },
    calls, units, synthesis, cache, notes, files,
  };
}

// The coverage manifest the gate publishes for one head.
export function coverageManifest({ manifest, units, providers, unitStatus, synthesis, verdict, findings, policy = null }) {
  const required = units.filter((u) => !u.skip);
  const covered = required.filter((u) => unitStatus.get(u.id)?.covered).length;
  return {
    version: 1, reviewer: REVIEWER_VERSION, repo: manifest.repo, pr: manifest.pr,
    base: manifest.base, mergeBase: manifest.mergeBase, head: manifest.head, manifest: manifest.digest,
    counts: {
      files: manifest.files.length, units: units.length, required: required.length, covered,
      skipped: units.length - required.length, failed: required.filter((u) => u.failed).length,
      percent: required.length ? Math.floor((covered / required.length) * 1000) / 10 : 100,
    },
    synthesis,
    providers,
    units: units.map((u) => {
      const s = unitStatus.get(u.id) || {};
      return { id: u.id, digest: u.digest ? u.digest.slice(0, 16) : null, status: u.skip ? 'skipped' : u.failed ? 'failed' : s.covered ? 'completed' : 'uncovered', reason: u.skip || u.failed || s.reason || null, by: s.by || [] };
    }),
    problems: manifest.problems,
    policy: policy && { diffChars: policy.size.chars, diffLimit: policy.size.limit, largest: policy.size.largest, fileLines: policy.files.limits, oversized: policy.files.blocking, debt: policy.files.debt, exempt: policy.files.exempt },
    findings,
    verdict,
  };
}
