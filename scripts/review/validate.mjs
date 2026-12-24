// Strict validation of model output. Anything off schema makes the whole call
// invalid, so its units stay uncovered; it never turns into a clean result.
// Over-length text is cut to its limit instead, so one long field never costs a finding.
import { SCHEMA, unitLabel } from './prompt.mjs';

const LOOKS_SECRET = /eyJ[\w-]{10,}\.|"(access|refresh|id)_token"|\b[0-9a-f]{40}\b|\bsk-[\w-]{20,}|\bgh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|xox[baprs]-[\w-]{10,}/;

export const looksSecret = (s) => LOOKS_SECRET.test(s);

// Model text is posted as markdown: neutralize hidden comment markers (which
// carry our data blocks) and mentions.
export function clean(s) {
  if (looksSecret(s)) return '(withheld: the text looked like it contained a credential)';
  return s.replace(/<!--/g, '&lt;!--').replace(/-->/g, '--&gt;').replace(/@/g, '&#64;');
}

// Cuts over-length strings to their schema limit and trims an over-long
// findings list by dropping the lowest severities first, never a high.
export function fit(v, s = SCHEMA) {
  if (s.type === 'string') return typeof v === 'string' && s.maxLength !== undefined ? v.slice(0, s.maxLength) : v;
  if (s.type === 'array' && Array.isArray(v)) {
    let out = v.map((x) => fit(x, s.items));
    if (s.maxItems !== undefined && out.length > s.maxItems) {
      const rank = { high: 0, medium: 1, low: 2 };
      out = out.map((x, i) => [x, i]).sort((a, b) => (rank[a[0]?.severity] ?? 3) - (rank[b[0]?.severity] ?? 3) || a[1] - b[1])
        .slice(0, s.maxItems).sort((a, b) => a[1] - b[1]).map((p) => p[0]);
    }
    return out;
  }
  if (s.type === 'object' && v && typeof v === 'object' && !Array.isArray(v)) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, s.properties[k] ? fit(x, s.properties[k]) : x]));
  }
  return v;
}

export function checkSchema(value, schema = SCHEMA, at = '$') {
  const errs = [];
  const walk = (v, s, p) => {
    if (s.type === 'object') {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return errs.push(`${p} is not an object`);
      for (const k of s.required || []) if (!(k in v)) errs.push(`${p}.${k} is missing`);
      for (const k of Object.keys(v)) {
        if (!s.properties[k]) { if (s.additionalProperties === false) errs.push(`${p}.${k} is not allowed`); continue; }
        walk(v[k], s.properties[k], `${p}.${k}`);
      }
    } else if (s.type === 'array') {
      if (!Array.isArray(v)) return errs.push(`${p} is not a list`);
      if (s.maxItems !== undefined && v.length > s.maxItems) errs.push(`${p} has more than ${s.maxItems} items`);
      v.forEach((x, i) => walk(x, s.items, `${p}[${i}]`));
    } else if (s.type === 'string') {
      if (typeof v !== 'string') return errs.push(`${p} is not a string`);
      if (s.maxLength !== undefined && v.length > s.maxLength) errs.push(`${p} is too long`);
      if (s.enum && !s.enum.includes(v)) errs.push(`${p} is not one of ${s.enum.join(', ')}`);
    } else if (s.type === 'integer') {
      if (!Number.isInteger(v)) return errs.push(`${p} is not an integer`);
      if (s.minimum !== undefined && v < s.minimum) errs.push(`${p} is below ${s.minimum}`);
    }
    return null;
  };
  walk(value, schema, at);
  return errs;
}

// Finds the unit that shows the cited line. Path must match a manifest path
// exactly, so a traversal or invented path can never verify.
export function locate(f, units) {
  for (const u of units) {
    if (u.path !== f.path || !u.newLines) continue;
    if (f.side === 'new' ? u.newLines.has(f.line) : u.oldLines.has(f.line)) return u;
  }
  return null;
}

// raw: the provider's parsed object (or a string to parse).
// shardUnits: units this call was shown. allUnits: every unit, for synthesis lines.
export function validateOutput(raw, { shardUnits, allUnits = shardUnits, kind = 'shard', priorIds = [] }) {
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { return { ok: false, error: 'output is not valid JSON' }; }
  }
  value = fit(value);
  const errs = checkSchema(value);
  if (errs.length) return { ok: false, error: `schema: ${errs.slice(0, 3).join('; ')}` };

  const byLabel = new Map(shardUnits.map((u, i) => [unitLabel(i), u.id]));
  const ids = new Set(shardUnits.map((u) => u.id));
  const notes = new Map();
  if (kind === 'shard') {
    for (const n of value.notes) {
      const id = byLabel.get(n.unit);
      if (!id) return { ok: false, error: `note for a unit not in this call: ${clean(n.unit.slice(0, 40))}` };
      if (notes.has(id)) return { ok: false, error: `two notes for ${n.unit.slice(0, 10)}` };
      if (!n.note.trim()) return { ok: false, error: 'empty note' };
      notes.set(id, clean(n.note));
    }
  }
  const pool = kind === 'synthesis' ? allUnits : shardUnits;
  const findings = value.findings.map((f) => {
    const u = locate(f, pool);
    return {
      path: u ? f.path : clean(f.path), line: f.line, side: f.side, severity: f.severity,
      title: clean(f.title), body: clean(f.body),
      unit: u ? u.id : null, verified: Boolean(u),
    };
  });
  const prior = new Set(priorIds);
  const resolved = kind === 'shard'
    ? value.resolved.filter((r) => prior.has(r.id) && !looksSecret(r.evidence)).map((r) => ({ id: r.id, evidence: clean(r.evidence) }))
    : [];
  return { ok: true, summary: clean(value.summary), findings, notes, resolved, missing: [...ids].filter((id) => !notes.has(id)) };
}
