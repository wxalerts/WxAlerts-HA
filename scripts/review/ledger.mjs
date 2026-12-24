// Findings ledger across heads. A high stays open until a recorded
// disposition; rephrasing, line shifts or a reviewer not repeating it do not clear it.
import { sha256 } from './config.mjs';

const words = (s) => new Set(String(s).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3));

export function similarity(a, b) {
  const x = words(a), y = words(b);
  if (!x.size || !y.size) return 0;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both);
}

export const LINE_WINDOW = 15;

// Matching only dedupes and carries dispositions; an unmatched high becomes a
// new open entry, so a strict match can never clear anything.
export function sameProblem(entry, f) {
  if (entry.path !== f.path || entry.side !== f.side) return false;
  return Math.abs(entry.line - f.line) <= LINE_WINDOW && similarity(entry.title, f.title) >= 0.3;
}

// A maintainer's false positive carries over only to the same problem at the same place.
const strictSame = (entry, f) => entry.path === f.path && entry.side === f.side
  && Math.abs(entry.line - f.line) <= LINE_WINDOW && similarity(entry.title, f.title) >= 0.6;

const matches = (e, f) => (e.status === 'disposed' && e.disposition?.kind === 'false-positive' ? strictSame(e, f) : sameProblem(e, f));

export function fileDigests(units) {
  const by = new Map();
  for (const u of units) by.set(u.path, [...(by.get(u.path) || []), u.digest || u.failed || u.skip || '']);
  return new Map([...by].map(([p, ds]) => [p, sha256(ds.join('|'))]));
}

export const entryId = (f, head) => `H${sha256(`${f.path}|${f.side}|${f.line}|${f.title}|${head}`).slice(0, 8)}`;

// prior: entries from the latest trusted gate block. highs: validated high
// findings at this head ({ path, line, side, title, body, provider, verified }).
// resolutions: [{ id, provider, evidence }]. dispositions: maintainer records.
export function reconcileLedger({ prior = [], highs, resolutions = [], dispositions = [], head, digests, renames = new Map(), statuses = new Map() }) {
  const entries = prior.map((e) => ({ ...e }));
  // A renamed file keeps its open highs under the new path.
  for (const e of entries) if (e.status === 'open' && renames.has(e.path)) e.path = renames.get(e.path);
  const byId = new Map(entries.map((e) => [e.id, e]));

  // Each disposition comment applies once; a reopened high needs a new one.
  for (const d of dispositions) {
    const e = byId.get(d.id);
    if (!e || e.status === 'disposed' || (e.consumed || []).includes(d.comment)) continue;
    e.status = 'disposed';
    e.consumed = [...(e.consumed || []), d.comment];
    // Bound to the head the maintainer saw the finding at, not the head being processed.
    e.disposition = { kind: d.kind, by: d.by, reason: d.reason, head: e.lastHead, at: head };
  }

  const hitThisHead = new Set();
  const added = [];
  for (const f of highs) {
    const e = entries.find((x) => matches(x, f));
    if (!e) {
      const n = {
        id: entryId(f, head), path: f.path, line: f.line, side: f.side, title: f.title, verified: f.verified,
        providers: [f.provider], firstHead: head, lastHead: head, fileDigest: f.carried ? (f.fileDigest || null) : (digests.get(f.path) || null), status: 'open',
        ...(statuses.get(f.path) === 'added' ? { added: true } : {}),
      };
      entries.push(n); byId.set(n.id, n); added.push(n.id); hitThisHead.add(n.id);
      continue;
    }
    hitThisHead.add(e.id);
    e.lastHead = head;
    e.line = f.line;
    // A carried high keeps the digest from when it was found, so a fix since then can still be verified.
    if (!f.carried) e.fileDigest = digests.get(f.path) || e.fileDigest;
    if (statuses.get(f.path) === 'added') e.added = true;
    if (!e.providers.includes(f.provider)) e.providers.push(f.provider);
    // A disposition made at this head already saw this head's reports.
    const keepDisposed = e.status === 'disposed' && (e.disposition?.kind === 'false-positive' || e.disposition?.head === head);
    if (e.status !== 'open' && !keepDisposed) {
      e.status = 'open';
      e.reopened = head;
      delete e.disposition;
    }
  }

  for (const r of resolutions) {
    const e = byId.get(r.id);
    if (!e || e.status !== 'open' || hitThisHead.has(e.id)) continue;
    const now = digests.get(e.path);
    if (!e.fileDigest || !now || now === e.fileDigest) continue;
    e.status = 'resolved';
    e.disposition = { kind: 'verified-fixed', by: r.provider, reason: r.evidence, head, at: head };
  }

  // A high on a file that is no longer in the PR (reverted, removed or renamed) is gone with it.
  // A file the PR added may have been renamed since the entry was recorded, which the merge base cannot show:
  // while the PR adds any file, such an entry stays open.
  const anyAdded = [...statuses.values()].includes('added');
  for (const e of entries) {
    if (e.status === 'open' && e.fileDigest && !(e.added && anyAdded) && !hitThisHead.has(e.id) && !digests.has(e.path)) {
      e.status = 'resolved';
      e.disposition = { kind: 'left-diff', by: 'gate', reason: 'the file is no longer part of this PR', head, at: head };
    }
  }

  return { entries, open: entries.filter((e) => e.status === 'open'), added };
}
