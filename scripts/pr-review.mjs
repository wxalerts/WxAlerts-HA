// PR reviewer entry point. MODE=provider (PROVIDER=claude|codex) reviews one
// head; MODE=gate decides and posts the summary; MODE=plan prints the plan and
// estimated calls without calling a model or posting. Wiki: Dev-Claude-PR-Reviewer.
import { appendFileSync } from 'node:fs';
import { makeClient } from './review/forgejo.mjs';
import { loadSettings, readRules, PROVIDER_DEFAULTS, REVIEWER_VERSION } from './review/config.mjs';
import { makeAdapter } from './review/providers.mjs';
import { runProvider } from './review/run-provider.mjs';
import { runGate } from './review/run-gate.mjs';
import { buildManifest, blobFetcher } from './review/manifest.mjs';
import { checkPolicy } from './review/policy.mjs';
import { buildUnits, buildPlan } from './review/units.mjs';

const env = process.env;
const MODE = env.MODE || 'provider';
const output = (k, v) => { if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${k}=${v}\n`); };
for (const k of ['FORGEJO_TOKEN', 'FORGEJO_API', 'REPO', 'PR_NUMBER']) {
  if (!env[k]) { console.error(`missing env ${k}`); process.exit(2); }
}
const settings = loadSettings(env);
const client = makeClient({ api: env.FORGEJO_API, repo: env.REPO, token: env.FORGEJO_TOKEN });
const bots = { claude: env.CLAUDE_BOT || PROVIDER_DEFAULTS.claude.bot, codex: env.CODEX_BOT || PROVIDER_DEFAULTS.codex.bot };
const gateBot = env.GATE_BOT || bots.claude;
console.log(`reviewer ${REVIEWER_VERSION} mode ${MODE}`);

if (MODE === 'plan') {
  const pr = await client.json(`/pulls/${env.PR_NUMBER}`);
  const manifest = await buildManifest({ client, pr, settings });
  const units = buildUnits(manifest, settings);
  const rules = readRules();
  const policy = await checkPolicy(manifest, blobFetcher(client));
  console.log(`size rules: reviewable diff ${policy.size.chars} of ${policy.size.limit} characters${policy.size.over ? ' (SPLIT REQUIRED, no model calls)' : ''}; files over ${policy.files.limits.limit} lines that block: ${policy.files.blocking.map((f) => f.path).join(', ') || 'none'}; debt: ${policy.files.debt.length}`);
  for (const provider of ['claude', 'codex']) {
    const ctx = { provider, model: PROVIDER_DEFAULTS[provider].model || 'default', version: REVIEWER_VERSION, rulesDigest: rules.digest, mergeBase: manifest.mergeBase };
    const plan = buildPlan({ units, cache: new Map(), ctx, settings });
    console.log(`${provider}: ${manifest.files.length} files, ${units.length} units (${units.filter((u) => u.skip).length} skipped, ${units.filter((u) => u.failed).length} failed), ${plan.total} tokens, ${plan.shards.length} shards, cross file pass ${plan.synthesis}, estimated calls ${policy.blocked ? '0 (blocked by the size rules)' : plan.calls}${plan.overBudget ? ' OVER CAP' : ''}`);
  }
  if (manifest.problems.length) console.log(`manifest problems: ${manifest.problems.join('; ')}`);
  process.exit(0);
}

if (MODE === 'gate') {
  const outcomes = { claude: env.CLAUDE_OUTCOME, codex: env.CODEX_OUTCOME };
  const r = await runGate({ client, prNumber: env.PR_NUMBER, bots, gateBot, outcomes, settings });
  console.log(`gate verdict ${r.verdict}${r.reason ? `: ${r.reason}` : ''}`);
  process.exit(r.pass ? 0 : 1);
}

// Provider mode always exits 0; the gate decides.
const provider = env.PROVIDER || 'claude';
const model = env.MODEL || PROVIDER_DEFAULTS[provider]?.model || '';
// DRY_RUN: reads the real PR, calls the real model, writes nothing to Forgejo. What
// would have been posted is kept in memory so the gate can be computed from it.
const DRY = Boolean(env.DRY_RUN);
const posted = [];
const dry = !DRY ? client : {
  ...client,
  post: async (path, body) => { posted.push({ path, body }); console.log(`DRY_RUN would POST ${path}`); return { id: 900000 + posted.length }; },
  paged: async (path, o) => {
    const items = await client.paged(path, o);
    if (!/\/reviews$/.test(path)) return items;
    const fake = posted.filter((p) => /\/reviews$/.test(p.path)).map((p, i) => ({ id: 900000 + i + 1, user: { login: env.BOT_NAME || bots[provider] }, body: p.body.body, commit_id: p.body.commit_id }));
    return [...items, ...fake];
  },
};
try {
  const trace = DRY ? (t) => console.log(`claude call ${JSON.stringify(t)}`) : undefined;
  const adapter = makeAdapter(provider, { env, model, settings, trace });
  const r = await runProvider({
    client: dry, adapter, provider, model, bot: env.BOT_NAME || bots[provider], gateBot, prNumber: env.PR_NUMBER, settings, rules: readRules(),
  });
  console.log(`outcome=${r.outcome} ${r.reason || ''}`);
  if (DRY) {
    console.log(`DRY_RUN counts ${JSON.stringify(r.counts || null)}`);
    const g = await runGate({ client: dry, prNumber: env.PR_NUMBER, bots, gateBot, outcomes: { [provider]: r.outcome }, settings });
    console.log(`DRY_RUN gate would be ${g.verdict} pass=${g.pass}${g.reason ? ` (${g.reason})` : ''}`);
    process.exit(0);
  }
  output('outcome', r.outcome);
} catch (e) {
  console.error(`reviewer error: ${e.message}`);
  output('outcome', 'error');
}
