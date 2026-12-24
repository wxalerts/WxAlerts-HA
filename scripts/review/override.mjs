// Maintainer commands in PR comments. Only listed maintainers count; nothing
// here is ever applied automatically.
//   /review-override <full head sha> expires <ISO time> reason: <text>
//   /review-disposition <ledger id> fixed|false-positive <reason>

const OVERRIDE = /^\/review-override\s+([0-9a-f]{40})\s+expires\s+(\S+)\s+reason:\s*(.+)$/m;
const DISPOSITION = /^\/review-disposition\s+(H[0-9a-f]{8})\s+(fixed|false-positive)\s+(.+)$/gm;

export function findOverride(comments, { head, maintainers, now = new Date(), maxDays = 7 }) {
  const seen = [];
  for (const c of [...comments].sort((a, b) => b.id - a.id)) {
    const m = OVERRIDE.exec(c.body || '');
    if (!m) continue;
    const by = c.user?.login;
    const rec = { by, sha: m[1], expires: m[2], reason: m[3].trim().slice(0, 500), comment: c.id };
    const created = new Date(c.created_at);
    const expires = new Date(m[2]);
    let invalid = null;
    if (!maintainers.includes(by)) invalid = 'not posted by a maintainer';
    else if (m[1] !== head) invalid = 'for a different head (a push voids an override)';
    else if (Number.isNaN(expires.getTime())) invalid = 'expiry is not a date';
    else if (expires <= now) invalid = 'expired';
    else if (expires - created > maxDays * 86_400_000) invalid = `expiry more than ${maxDays} days after the comment`;
    else if (rec.reason.length < 10) invalid = 'reason too short';
    if (!invalid) return { valid: rec, ignored: seen };
    seen.push({ ...rec, invalid });
  }
  return { valid: null, ignored: seen };
}

export function findDispositions(comments, { maintainers }) {
  const out = [];
  for (const c of [...comments].sort((a, b) => a.id - b.id)) {
    if (!maintainers.includes(c.user?.login)) continue;
    for (const m of (c.body || '').matchAll(DISPOSITION)) {
      out.push({ id: m[1], kind: m[2], reason: m[3].trim().slice(0, 500), by: c.user.login, comment: c.id });
    }
  }
  return out;
}
