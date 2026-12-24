// Forgejo API client with bounded retries, timeouts and checked pagination.

export class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function makeClient({ api, repo, token, fetchImpl = fetch, retries = 2, timeoutMs = 30_000, pageSize = 50 }) {
  const base = `${api}/repos/${repo}`;
  async function request(path, init = {}) {
    const url = path.startsWith('http') ? path : `${base}${path}`;
    let last;
    const tries = init.method && init.method !== 'GET' ? 0 : retries;
    for (let attempt = 0; attempt <= tries; attempt++) {
      try {
        const r = await fetchImpl(url, {
          ...init,
          signal: AbortSignal.timeout(timeoutMs),
          headers: { Authorization: `token ${token}`, 'Content-Type': 'application/json', ...init.headers },
        });
        if (r.ok) return r;
        const text = await r.text().catch(() => '');
        last = new ApiError(`${init.method || 'GET'} ${path}: ${r.status} ${text.slice(0, 200)}`, r.status);
        if (r.status < 500 && r.status !== 429) throw last;
      } catch (e) {
        if (e instanceof ApiError && e.status < 500 && e.status !== 429) throw e;
        last = e;
      }
      if (attempt < tries) await sleep(500 * 2 ** attempt);
    }
    throw last;
  }

  const json = async (path, init) => (await request(path, init)).json();
  const text = async (path) => (await request(path)).text();
  const bytes = async (path) => Buffer.from(await (await request(path)).arrayBuffer());

  // Reads every page and checks the total the server announced. A short or
  // inconsistent listing throws: a partial list is never treated as complete.
  // loose: a pending review by another user is counted in the total but not listed, so read until an empty page.
  async function paged(path, { expect, loose = false } = {}) {
    const items = [];
    let total = null;
    for (let page = 1; page <= 1000; page++) {
      const sep = path.includes('?') ? '&' : '?';
      const r = await request(`${path}${sep}limit=${pageSize}&page=${page}`);
      const header = r.headers.get('x-total-count');
      if (header !== null && !loose) total = Number(header);
      const batch = await r.json();
      if (!Array.isArray(batch)) throw new ApiError(`${path}: page ${page} is not a list`, 0);
      items.push(...batch);
      if (batch.length === 0 || (!loose && (total !== null ? items.length >= total : batch.length < pageSize))) break;
    }
    if (total !== null && items.length !== total) throw new ApiError(`${path}: got ${items.length} of ${total} items`, 0);
    if (expect !== undefined && items.length !== expect) throw new ApiError(`${path}: got ${items.length}, PR says ${expect}`, 0);
    return items;
  }

  const post = (path, body) => json(path, { method: 'POST', body: JSON.stringify(body) });

  return { request, json, text, bytes, paged, post, repo };
}
