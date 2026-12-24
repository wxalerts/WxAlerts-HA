// Reviewer settings. Everything here comes from the trusted base branch.
// Design: wiki Dev-Claude-PR-Reviewer.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

export const REVIEWER_VERSION = readFileSync(new URL('./VERSION', import.meta.url), 'utf8').trim();

export const sha256 = (s) => createHash('sha256').update(s).digest('hex');

// Conservative token estimate for code: about 3.2 characters per token.
export const estimateTokens = (text) => Math.ceil(text.length / 3.2);

export const DEFAULTS = {
  unitMaxTokens: 20_000,
  hunkOverlapLines: 40,
  shardBudgetTokens: 80_000,
  maxUnitsPerShard: 40,
  promptReserveTokens: 12_000,
  maxCallsPerHead: 40,
  maxRetries: 2,
  deadlineMs: 45 * 60_000,
  claudeTimeoutMs: 300_000,
  codexTimeoutMs: 600_000,
  claudeConcurrency: 2,
  codexConcurrency: 1,
  maxBlobBytes: 5_000_000,
  overrideMaxDays: 7,
  maintainers: ['cchance'],
};

export const PROVIDER_DEFAULTS = {
  claude: { model: 'claude-sonnet-5-6', bot: 'claude-reviewer' },
  codex: { model: '', bot: 'codex-reviewer' },
};

// Narrow skip policy: only files with no reviewable source. Recorded per file.
const SKIP_RULES = [
  [/(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|uv\.lock|Gemfile\.lock|go\.sum|pubspec\.lock|composer\.lock)$/, 'lockfile'],
  [/\.min\.(js|css)$/, 'minified bundle'],
  [/\.(js|css)\.map$|\.map$/, 'source map'],
  [/\.(png|jpe?g|webp|gif|ico|bmp|tiff?|avif|woff2?|ttf|otf|eot|pdf|zip|gz|tgz|bz2|xz|7z|jar|so|dylib|dll|exe|wasm|mp3|mp4|mov|ogg|wav|webm|bin|dat|db|sqlite3?|pbf|mbtiles|glb|npy|parquet|tar)$/i, 'binary asset'],
];

// Owner rules, checked before any model call. A PR over MAX_DIFF_CHARS of
// reviewable diff must be split. File length: `preferred` is the target and
// `limit` is hard, with no justification escape. Added or grown files over it block.
export const MAX_DIFF_CHARS = 250_000;
export const FILE_LINES = { preferred: 400, limit: 500 };

// Generated or data files exempt from the file length rule (on top of the skip
// policy). Lives in the trusted base, so a PR cannot exempt itself.
const SIZE_EXEMPT = [
  [/(^|\/)(fixtures?|__fixtures__|testdata)\//, 'test fixture'],
  [/(^|\/)__snapshots__\/|\.snap$/, 'snapshot'],
  [/(^|\/)(vendor|third_party)\//, 'vendored code'],
  [/(^|\/)tests?\/(.*\/)?schema\.sql$/, 'SQL schema mirror'],
  [/\.generated\.[a-z]+$|_pb2\.py$/, 'generated code'],
];

export function sizeExemptReason(path) {
  for (const [re, why] of SIZE_EXEMPT) if (re.test(path)) return why;
  return null;
}

export function skipReason(path) {
  for (const [re, why] of SKIP_RULES) if (re.test(path)) return why;
  return null;
}

export function loadSettings(env = process.env) {
  const num = (k, d) => (env[k] && Number.isFinite(Number(env[k])) ? Number(env[k]) : d);
  return {
    ...DEFAULTS,
    shardBudgetTokens: num('REVIEW_SHARD_TOKENS', DEFAULTS.shardBudgetTokens),
    maxCallsPerHead: num('REVIEW_MAX_CALLS', DEFAULTS.maxCallsPerHead),
    deadlineMs: num('REVIEW_DEADLINE_MIN', DEFAULTS.deadlineMs / 60_000) * 60_000,
    maintainers: env.REVIEW_MAINTAINERS ? env.REVIEW_MAINTAINERS.split(',').map((s) => s.trim()).filter(Boolean) : DEFAULTS.maintainers,
  };
}

// Repo rules come from the base checkout, never from the PR.
export function readRules(readFile = (p) => readFileSync(p, 'utf8')) {
  const parts = [];
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    try { parts.push(readFile(name)); } catch { /* absent */ }
  }
  const uniq = [...new Set(parts)];
  const text = uniq.join('\n\n');
  return { text, digest: sha256(text) };
}
