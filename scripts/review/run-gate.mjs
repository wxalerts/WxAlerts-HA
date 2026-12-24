// The gate job: rebuilds the unit list itself, reads the providers' data for
// this exact head, decides, re-checks the head and posts one summary.
import { buildManifest, StaleHeadError, movedFrom, blobFetcher } from './manifest.mjs';
import { checkPolicy } from './policy.mjs';
import { buildUnits } from './units.mjs';
import { trustedBlocks, coverageManifest } from './coverage.mjs';
import { decide, accept, PROVIDERS } from './gate.mjs';
import { findOverride, findDispositions } from './override.mjs';
import { gateBody } from './post.mjs';
import { isDraft } from './run-provider.mjs';
import { readRules } from './config.mjs';

export async function runGate({ client, prNumber, bots, gateBot, outcomes = {}, settings, rules = readRules(), log = console.log, now = () => new Date() }) {
  const pr = await client.json(`/pulls/${prNumber}`);
  const comments = await client.paged(`/issues/${prNumber}/comments`);
  const gateBlocks = trustedBlocks(comments, gateBot, 'gate');
  const priorLedger = gateBlocks[0]?.ledger || [];
  const head = pr.head.sha;
  const manifestStub = { head, mergeBase: pr.merge_base || null, base: pr.base.sha, repo: client.repo, pr: prNumber, files: [], problems: [] };

  let manifest = manifestStub, units = [], decision, policy = null;
  const seenBlocks = [...(gateBlocks[0]?.ingested || [])];
  if (isDraft(pr)) decision = decide({ manifest, units, blocks: {}, priorLedger, draft: true });
  else {
    try { manifest = await buildManifest({ client, pr, settings }); } catch (e) {
      if (e instanceof StaleHeadError) return { pass: false, verdict: 'stale', reason: e.message };
      throw e;
    }
    units = buildUnits(manifest, settings);
    policy = await checkPolicy(manifest, blobFetcher(client));
    manifest.problems.push(...policy.files.problems);
    const reviews = await client.paged(`/pulls/${prNumber}/reviews`, { loose: true });
    const ingested = new Set(gateBlocks[0]?.ingested || []);
    const blocks = {}, carried = [];
    for (const p of PROVIDERS) {
      const all = trustedBlocks(reviews, bots[p], 'provider').filter((b) => b.provider === p);
      blocks[p] = all.filter((b) => b.head === head);
      for (const b of all) {
        seenBlocks.push(b._id);
        // Highs from data the gate cannot use for coverage are carried, not dropped.
        if ((b.head === head && !accept(b, manifest, rules.digest)) || ingested.has(b._id)) continue;
        carried.push(...Object.entries(b.units || {}).flatMap(([id, r]) => (r.findings || []).filter((f) => f.severity === 'high').map((f) => ({ ...f, provider: p, carried: true, fileDigest: b.files?.[f.path] || null })))
          .concat((b.synthesis?.findings || []).filter((f) => f.severity === 'high').map((f) => ({ ...f, provider: p, carried: true, fileDigest: b.files?.[f.path] || null }))));
      }
    }
    const ov = findOverride(comments, { head, maintainers: settings.maintainers, now: now(), maxDays: settings.overrideMaxDays });
    const dispositions = findDispositions(comments, { maintainers: settings.maintainers });
    decision = decide({ manifest, units, blocks, outcomes, priorLedger, dispositions, override: ov.valid, carried, policy, rulesDigest: rules.digest });
    decision.ignoredOverrides = ov.ignored.filter((o) => o.sha === head);
  }

  const coverage = units.length || !isDraft(pr) ? coverageManifest({
    manifest, units, providers: decision.providers, unitStatus: decision.unitStatus,
    synthesis: decision.synthesis, verdict: decision.verdict, policy,
    findings: decision.findings.map((f) => ({ provider: f.provider, unit: f.unit, path: f.path, line: f.line, side: f.side, severity: f.severity, title: f.title, verified: f.verified })),
  }) : null;
  log(`coverage ${JSON.stringify({ head, verdict: decision.verdict, counts: coverage?.counts })}`);

  const again = await client.json(`/pulls/${prNumber}`);
  const moved = movedFrom(manifest, again);
  if (moved) return { pass: false, verdict: 'stale', reason: moved };

  const labelIgnored = (pr.labels || []).some((l) => l.name === 'review-override');
  const body = gateBody({ decision, coverage, manifest, labelIgnored, ignoredOverrides: decision.ignoredOverrides, ingested: [...new Set(seenBlocks)] });
  // A re-run that changes neither the visible summary nor the ledger posts nothing new.
  const visible = (b) => b.slice(0, b.lastIndexOf('<!-- wxr-review'));
  const latest = comments.filter((c) => c.user?.login === gateBot && trustedBlocks([c], gateBot, 'gate').length).sort((a, b) => b.id - a.id)[0];
  const same = latest && visible(latest.body) === visible(body)
    && JSON.stringify(trustedBlocks([latest], gateBot, 'gate')[0].ledger) === JSON.stringify(decision.ledger.entries)
    && JSON.stringify([...(trustedBlocks([latest], gateBot, 'gate')[0].ingested || [])].sort()) === JSON.stringify([...new Set(seenBlocks)].sort());
  if (!same) await client.post(`/issues/${prNumber}/comments`, { body });
  return { pass: decision.pass, verdict: decision.verdict, decision, coverage, posted: !same };
}
