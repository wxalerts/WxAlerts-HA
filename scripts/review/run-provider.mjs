// One provider's review of one PR head: plan, review every unit (or reuse a
// validated cached result), cross file pass, then post one review with data.
import { randomBytes } from 'node:crypto';
import { buildManifest, StaleHeadError, movedFrom, blobFetcher } from './manifest.mjs';
import { checkPolicy } from './policy.mjs';
import { buildUnits, buildPlan, reviewable } from './units.mjs';
import { fileDigests } from './ledger.mjs';
import { systemPrompt, shardPrompt, synthesisPrompt } from './prompt.mjs';
import { validateOutput } from './validate.mjs';
import { ProviderError } from './providers.mjs';
import { trustedBlocks, cacheFrom, providerRecord } from './coverage.mjs';
import { inlineComments, seenMarkers, providerBody, postProviderReview } from './post.mjs';
import { REVIEWER_VERSION, estimateTokens } from './config.mjs';

export const isDraft = (pr) => Boolean(pr.draft) || /^\s*\[?\s*(wip|draft)\b/i.test(pr.title || '');

async function pool(items, limit, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) { const i = next++; await fn(items[i], i); }
  });
  await Promise.all(workers);
}

export async function runProvider({ client, adapter, provider, model, bot, gateBot, prNumber, settings, rules, log = console.log, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const started = now();
  const pr = await client.json(`/pulls/${prNumber}`);
  if (isDraft(pr)) return { outcome: 'draft' };
  if (!adapter) return { outcome: 'unavailable', reason: `no credentials for ${provider}` };

  let manifest;
  try { manifest = await buildManifest({ client, pr, settings }); } catch (e) {
    if (e instanceof StaleHeadError) return { outcome: 'stale', reason: e.message };
    throw e;
  }
  // Size rules are decided without a model; the gate reports them.
  const policy = await checkPolicy(manifest, blobFetcher(client));
  if (policy.blocked) {
    log(`no model calls: ${policy.size.over ? `diff is ${policy.size.chars} characters, over ${policy.size.limit}` : `${policy.files.blocking.length} file(s) over ${policy.files.limits.limit} lines`}`);
    return { outcome: 'policy', reason: 'blocked by the size rules before review', policy };
  }
  const units = buildUnits(manifest, settings);
  const byId = new Map(units.map((u) => [u.id, u]));
  const reviews = await client.paged(`/pulls/${prNumber}/reviews`, { loose: true });
  const own = trustedBlocks(reviews, bot, 'provider');
  const cache = cacheFrom(own);
  // The call cap is per head, across re-runs.
  const usedBefore = own.filter((b) => b.head === manifest.head && b.mergeBase === manifest.mergeBase).reduce((s, b) => s + (b.calls || 0), 0);
  const cap = Math.max(0, settings.maxCallsPerHead - usedBefore);
  const run = { ...settings, maxCallsPerHead: cap };
  const comments = await client.paged(`/issues/${prNumber}/comments`);
  const priorLedger = trustedBlocks(comments, gateBot, 'gate')[0]?.ledger || [];
  const openHighs = priorLedger.filter((e) => e.status === 'open');

  const ctx = { provider, model: model || 'default', version: REVIEWER_VERSION, rulesDigest: rules.digest, mergeBase: manifest.mergeBase };
  // A file with an open high is re-reviewed whole, so a fix can be verified.
  const digests = fileDigests(units);
  const forced = new Set(openHighs.filter((e) => digests.get(e.path) && digests.get(e.path) !== e.fileDigest).map((e) => e.path));
  const planCache = new Map(cache);
  const baseKeys = buildPlan({ units, cache: new Map(), ctx, settings: run }).keys;
  for (const u of units) if (forced.has(u.path)) planCache.delete(baseKeys.get(u.id));
  const plan = buildPlan({ units, cache: planCache, ctx, settings: run });
  log(`plan ${plan.digest.slice(0, 12)}: ${units.length} units, ${plan.reviewable} reviewable, ${plan.cached} cached, ${plan.shards.length} shards, cross file pass ${plan.synthesis}, estimated model calls ${plan.calls} (${cap} of ${settings.maxCallsPerHead} left for this head)`);

  const results = new Map();
  const inShards = new Set(plan.shards.flatMap((s) => s.unitIds));
  for (const u of units) {
    if (u.skip) continue;
    if (u.failed) { results.set(u.id, { status: 'failed', error: u.failed, digest: null }); continue; }
    const key = plan.keys.get(u.id), hit = cache.get(key);
    if (!inShards.has(u.id) && hit) results.set(u.id, { status: 'ok', key, digest: u.digest, findings: hit.findings, note: hit.note, from: 'cache' });
  }

  let calls = 0, down = null;
  const summaries = [], candidates = [];
  let resolved = [];
  const system = systemPrompt({ provider, rules: rules.text });
  const budgetLeft = () => calls < cap && now() - started < settings.deadlineMs;

  async function call(user, check) {
    let lastError = 'not attempted';
    for (let attempt = 0; attempt <= settings.maxRetries; attempt++) {
      if (down) return { error: `provider unavailable: ${down}` };
      if (!budgetLeft()) return { error: calls >= cap ? `call budget used (${settings.maxCallsPerHead} per head)` : 'time budget used' };
      calls++;
      try {
        const v = check(await adapter({ system, user }));
        if (v.ok) return v;
        lastError = `invalid output (${v.error})`;
      } catch (e) {
        if (!(e instanceof ProviderError)) { lastError = `call failed: ${e.message}`; break; }
        lastError = e.message;
        if (e.unavailable) { down = e.message; return { error: lastError }; }
        if (!e.transient) return { error: lastError };
        // Back off before the next attempt, honoring retry-after, only if the deadline still allows it.
        const wait = Math.min(60_000, e.retryAfterMs ?? 1000 * 2 ** attempt);
        if (attempt < settings.maxRetries && started + settings.deadlineMs - now() > wait) await sleep(wait);
      }
    }
    return { error: lastError };
  }

  if (plan.overBudget) {
    for (const id of inShards) results.set(id, { status: 'failed', error: `plan needs ${plan.calls} calls, over the ${cap} left of the cap of ${settings.maxCallsPerHead} per head; a maintainer can raise REVIEW_MAX_CALLS for this repo`, digest: byId.get(id).digest });
  } else {
    await pool(plan.shards, provider === 'codex' ? settings.codexConcurrency : settings.claudeConcurrency, async (shard) => {
      const shardUnits = shard.unitIds.map((id) => byId.get(id));
      // A prior high is offered only in a call that shows every section of its file.
      const inShard = new Set(shard.unitIds);
      const whole = (path) => { const of = units.filter((u) => u.path === path && !u.skip && !u.failed); return of.length > 0 && of.every((u) => inShard.has(u.id)); };
      const priorHighs = openHighs.filter((e) => forced.has(e.path) && whole(e.path));
      const user = shardPrompt({ pr, units: shardUnits, priorHighs, nonce: randomBytes(8).toString('hex') });
      const v = await call(user, (raw) => validateOutput(raw, { shardUnits, priorIds: priorHighs.map((h) => h.id) }));
      if (!v.ok) { for (const u of shardUnits) results.set(u.id, { status: 'failed', error: v.error, digest: u.digest }); return; }
      summaries.push(v.summary);
      candidates.push(...v.resolved.filter((r) => r.evidence.trim().length >= 10).map((r) => ({ ...r, path: priorHighs.find((h) => h.id === r.id).path })));
      for (const u of shardUnits) {
        const mine = v.findings.filter((f) => (f.unit ?? (shardUnits.find((x) => x.path === f.path) || shardUnits[0]).id) === u.id)
          .map((f) => ({ ...f, unit: u.id }));
        if (v.missing.includes(u.id)) results.set(u.id, { status: 'failed', error: 'provider returned no note for this unit', digest: u.digest, findings: mine });
        else results.set(u.id, { status: 'ok', key: plan.keys.get(u.id), digest: u.digest, findings: mine, note: v.notes.get(u.id) });
      }
    });
  }

  resolved = candidates.filter((r) => units.filter((u) => u.path === r.path && !u.skip).every((u) => results.get(u.id)?.status === 'ok' && !results.get(u.id).from && !u.failed))
    .map(({ id, evidence }) => ({ id, evidence }));
  const rev = reviewable(units);
  const allOk = rev.every((u) => results.get(u.id)?.status === 'ok') && !units.some((u) => u.failed);
  let synthesis = { status: 'none', units: [], findings: [], complete: false };
  if (plan.synthesis === 'implied') synthesis = { status: allOk ? 'implied' : 'failed', units: allOk ? rev.map((u) => u.id) : [], findings: [], complete: allOk };
  else if (plan.synthesis === 'cached') {
    const hit = cache.get(plan.synthKey);
    synthesis = { status: hit.status, units: rev.map((u) => u.id), findings: hit.findings || [], complete: true, from: 'cache' };
  } else if (plan.synthesis === 'needed') {
    if (!allOk) synthesis = { status: 'failed', error: 'not every unit was reviewed', units: [], findings: [], complete: false };
    else {
      const notes = rev.map((u) => ({ unit: u.id, note: results.get(u.id).note }));
      const so = rev.flatMap((u) => results.get(u.id).findings || []);
      const user = synthesisPrompt({ pr, manifest, notes, findings: so, nonce: randomBytes(8).toString('hex') });
      if (estimateTokens(user) > settings.shardBudgetTokens) synthesis = { status: 'failed', error: 'cross file input over the call budget', units: [], findings: [], complete: false };
      else {
        const v = await call(user, (raw) => validateOutput(raw, { shardUnits: [], allUnits: units, kind: 'synthesis' }));
        synthesis = v.ok
          ? { status: 'ok', units: rev.map((u) => u.id), findings: v.findings.map((f) => ({ ...f, unit: 'synthesis' })), complete: true }
          : { status: 'failed', error: v.error, units: [], findings: [], complete: false };
      }
    }
  }

  let moved;
  try { moved = movedFrom(manifest, await client.json(`/pulls/${prNumber}`)); } catch (e) {
    const highs = [...results.values()].flatMap((r) => r.findings || []).concat(synthesis.findings).some((f) => f.severity === 'high');
    return { outcome: highs ? 'unposted-high' : 'error', reason: `head re-check failed: ${e.message}` };
  }
  if (moved) {
    const highs = [...results.values()].flatMap((r) => r.findings || []).concat(synthesis.findings).some((f) => f.severity === 'high');
    // Only the base moved: the head is still current, so found highs must still block.
    return { outcome: highs && !/^head moved/.test(moved) ? 'unposted-high' : 'stale', reason: moved };
  }

  const record = providerRecord({ provider, model, manifest, plan, results, synthesis, calls, rulesDigest: rules.digest, files: Object.fromEntries(digests) });
  record.resolved = resolved;
  const all = [...[...results.values()].flatMap((r) => r.findings || []), ...synthesis.findings];
  const counts = { required: rev.length + units.filter((u) => u.failed).length, ok: [...results.values()].filter((r) => r.status === 'ok').length, cached: [...results.values()].filter((r) => r.from === 'cache').length, failed: [...results.values()].filter((r) => r.status !== 'ok').length, skipped: units.filter((u) => u.skip).length, calls, high: 0, medium: 0, low: 0 };
  for (const f of all) counts[f.severity]++;

  const mine = reviews.filter((r) => r.user?.login === bot);
  const prior = [...mine];
  for (const r of mine.slice(-50)) prior.push(...(await client.json(`/pulls/${prNumber}/reviews/${r.id}/comments`).catch(() => [])));
  const { comments: inline, flat } = inlineComments(all, seenMarkers(prior));
  const body = providerBody({ provider, model, manifest, plan, counts, summaries, flat, record });
  try {
    await postProviderReview(client, prNumber, { head: manifest.head, body, comments: inline });
  } catch (e) {
    log(`posting the review failed: ${e.message}`);
    return { outcome: counts.high ? 'unposted-high' : 'error', reason: 'review not posted', counts, calls };
  }
  log(`${provider}: ${counts.ok}/${counts.required} units, ${calls} calls, ${counts.high} high, ${inline.length} new inline`);
  return { outcome: 'reviewed', record, counts, calls };
}
