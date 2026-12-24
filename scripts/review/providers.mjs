// Provider adapters. Each returns the raw structured output or throws a
// ProviderError; `transient` errors may be retried within the call budget.
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SCHEMA } from './prompt.mjs';

export class ProviderError extends Error {
  constructor(message, { transient = false, unavailable = false, retryAfterMs } = {}) {
    super(message); this.transient = transient; this.unavailable = unavailable; this.retryAfterMs = retryAfterMs;
  }
}

export function claudeAdapter({ apiKey, model, timeoutMs, fetchImpl = fetch, trace = () => {} }) {
  if (!apiKey) return null;
  return async ({ system, user }) => {
    let res;
    try {
      res = await fetchImpl('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({
          model, max_tokens: 32000, system,
          tools: [{ name: 'submit_review', description: 'Submit the review result.', input_schema: SCHEMA }],
          tool_choice: { type: 'auto' },
          messages: [{ role: 'user', content: user }],
        }),
      });
    } catch (e) {
      throw new ProviderError(`Anthropic request failed: ${e.name}`, { transient: true });
    }
    if (!res.ok) {
      trace({ http: res.status });
      const transient = res.status === 429 || res.status >= 500;
      const ra = Number(res.headers?.get?.('retry-after'));
      throw new ProviderError(`Anthropic API ${res.status}`, { transient, unavailable: res.status === 401 || res.status === 403, retryAfterMs: Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined });
    }
    let body;
    try { body = await res.json(); } catch (e) { throw new ProviderError(`unreadable Anthropic response: ${e.name}`, { transient: true }); }
    const tool = (body.content || []).find((c) => c.type === 'tool_use' && c.name === 'submit_review');
    trace({ http: res.status, stop_reason: body.stop_reason, tool: Boolean(tool), output_tokens: body.usage?.output_tokens });
    // Auto tool choice is valid with thinking on. No tool call fails this call only, so its units stay uncovered.
    if (!tool) throw new ProviderError(`no submit_review call (stop_reason ${body.stop_reason})`);
    return tool.input;
  };
}

const run = (cmd, args, opts, input) => new Promise((resolve, reject) => {
  const child = execFile(cmd, args, opts, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stderr })) : resolve(stdout)));
  child.stdin.on('error', () => { /* codex exited early; the exec callback reports it */ });
  child.stdin.end(input);
});

// The codex child gets a scrubbed environment: no Forgejo or job token, only
// what the CLI needs to find its own login. Wiki: Dev-Claude-PR-Reviewer.
export function codexEnv(env = process.env) {
  const keep = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'CODEX_HOME', 'TMPDIR', 'XDG_CONFIG_HOME'];
  return Object.fromEntries(keep.filter((k) => env[k] !== undefined).map((k) => [k, env[k]]));
}

// Limits are enforced by our own validation; the CLI schema keeps only structure.
export const structuralSchema = (s) => JSON.parse(JSON.stringify(s, (k, v) => (['maxLength', 'maxItems', 'minimum'].includes(k) ? undefined : v)));

// Anchored to the CLI's own error line, so text echoed from the PR cannot match.
const CODEX_LOGIN = /^(?:error|fatal)\b[:\s]+(?:not logged in|login required|unauthori[sz]ed)\b/im;

export function codexAdapter({ model, timeoutMs, exec = run, env = process.env }) {
  return async ({ system, user }) => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-review-'));
    try {
      await writeFile(join(dir, 'schema.json'), JSON.stringify(structuralSchema(SCHEMA)));
      const args = ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '--color', 'never',
        '-C', dir, '--output-schema', join(dir, 'schema.json'), '-o', join(dir, 'out.json'), ...(model ? ['-m', model] : []), '-'];
      try {
        await exec('codex', args, { cwd: dir, env: codexEnv(env), timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, `${system}\n\n${user}`);
      } catch (e) {
        if (e.code === 'ENOENT') throw new ProviderError('codex CLI not installed', { unavailable: true });
        const login = CODEX_LOGIN.test(String(e.stderr || '').slice(-1500));
        throw new ProviderError(e.killed ? 'codex timed out' : `codex exited ${e.code}`, { transient: !login, unavailable: login });
      }
      return await readFile(join(dir, 'out.json'), 'utf8');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}

export function makeAdapter(provider, { env = process.env, model, settings, trace }) {
  if (provider === 'claude') return claudeAdapter({ apiKey: env.ANTHROPIC_API_KEY, model, timeoutMs: settings.claudeTimeoutMs, trace });
  if (provider === 'codex') return codexAdapter({ model, timeoutMs: settings.codexTimeoutMs, env });
  return null;
}
