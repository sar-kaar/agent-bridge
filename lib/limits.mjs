// Long-term memory of limits, shared by every agent's process and kept across restarts and days. For each provider,
// model and command-line agent it knows WHY it is out (busy, quota, no credit, dead key, down) and UNTIL WHEN: the time
// the service states, or else a growing pause, so something that is out for a month costs a few tests, not thousands.
import path from 'node:path'; import crypto from 'node:crypto'; import { STATE, readJson, writeJson } from './state.mjs';
const FILE = () => path.join(STATE, 'limits.json');
const S = 1000, MIN = 60 * S, H = 60 * MIN, D = 24 * H;
export const LADDER = { rate: [MIN, 2 * MIN, 5 * MIN, 15 * MIN, H, 3 * H, 6 * H, 12 * H, D], quota: [H, 3 * H, 6 * H, 12 * H, D, 3 * D, 7 * D], credit: [D, 3 * D, 7 * D], auth: [6 * H, D, 3 * D, 7 * D], down: [30 * S, MIN, 5 * MIN, 15 * MIN, H, 3 * H, 6 * H] };
const LONG = new Set(['quota', 'credit', 'auth']);
const load = () => ({ out: {}, learned: {}, models: {}, ...readJson(FILE(), {}) });
const save = (l) => writeJson(FILE(), l);
export const fingerprint = (key) => key ? crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 8) : '';

const UNIT = { ms: 1, s: S, sec: S, second: S, m: MIN, min: MIN, minute: MIN, h: H, hr: H, hour: H, d: D, day: D, w: 7 * D, week: 7 * D, month: 30 * D };
const span = (t) => { let sum = 0; for (const m of t.matchAll(/(\d+(?:\.\d+)?)\s*(ms|months?|minutes?|mins?|m|seconds?|secs?|s|hours?|hrs?|h|days?|d|weeks?|w)(?![a-z])/gi)) { const u = m[2].toLowerCase(); sum += m[1] * (UNIT[u] ?? UNIT[u.replace(/s$/, '')] ?? 0); } return sum; };
// when does the service say it will work again? -> timestamp or null
export function statedReset(headers, body = '', now = Date.now()) {
  const ok = (t) => Number.isFinite(t) && t > now && t < now + 60 * D ? Math.max(t, now + 5 * S) : null;
  const val = (v) => { v = String(v).trim(); if (/^\d+(\.\d+)?$/.test(v)) { const n = Number(v); return n > 1e12 ? n : n > 1e9 ? n * S : now + n * S; } return span(v) ? now + span(v) : Date.parse(v); };
  const h = (n) => headers?.get?.(n); if (h('retry-after')) { const t = ok(val(h('retry-after'))); if (t) return t; }
  const b = String(body).slice(0, 6000); let m;
  if ((m = /(?:try again|retry|resets?|available(?: again)?|wait|renews?)[^.\n]{0,25}?\b(?:in|after|for)\s+((?:(?:about|~)\s*)?\d[\w\s.,]{0,40})/i.exec(b)) && span(m[1])) { const t = ok(now + span(m[1])); if (t) return t; }
  if ((m = /"?(?:retry_?(?:after|delay)|reset_?(?:at|time|s_at)?|X-RateLimit-Reset)"?\s*[:=]\s*"?([\dT:.\-+Zsmhd]+)/i.exec(b))) { const t = ok(val(m[1])); if (t) return t; }
  if ((m = /(?:try again|resets?|available(?: again)?|until|renews?)\s+(?:at|on|until)?\s*((?:\d{4}-\d\d-\d\d[T ]?[\d:.]*Z?)|(?:[A-Z][a-z]{2,8}\.? \d{1,2}(?:st|nd|rd|th)?(?:,? \d{4})?(?:,? (?:at )?\d{1,2}:\d\d(?: ?[AP]M)?)?))/i.exec(b))) {
    let x = m[1].replace(/(\d)(st|nd|rd|th)/, '$1').replace(/ at /, ' '); if (!/\d{4}/.test(x)) x = x.replace(/^(\S+ \d{1,2}),?/, `$1, ${new Date(now).getFullYear()}`); let t = Date.parse(x); if (t < now - D) { const y = new Date(t); y.setFullYear(y.getFullYear() + 1); t = +y; } t = ok(t); if (t) return t; }
  for (const n of ['x-ratelimit-reset', 'x-ratelimit-reset-requests', 'x-ratelimit-reset-tokens']) if (h(n)) { const t = ok(val(h(n))); if (t) return t; }
  return null;
}
export function classifyLimit(status, headers, body = '', now = Date.now()) {
  const b = String(body).slice(0, 6000), until = statedReset(headers, b, now); let kind;
  if (/credit balance|insufficient.{0,12}(funds|balance|credit)|out of credits|no credits|requires more credits|can only afford|payment required|purchase|prepaid/i.test(b) || status === 402) kind = 'credit';
  else if (status === 401 || status === 403 || /signed out|not (logged|signed) in|please (log ?in|sign in)|invalid api key|unauthorized/i.test(b)) kind = 'auth';
  else if (/usage ?limit|quota|per.?(day|week|month)|daily|weekly|monthly|free.{0,12}limit|allowance|limit_reached|sign up for/i.test(b) && !/per.?minute|\b[rt]pm\b/i.test(b)) kind = 'quota';
  else if (status === 429 || /rate.?limit|too many requests/i.test(b)) kind = 'rate'; else kind = 'down';
  return { kind, until, why: b.replace(/\s+/g, ' ').slice(0, 140) };
}
// ids: "groq", "groq|model-id", "cli:codex"
export function block(id, { kind, until = null, why = '', stated = !!until }, { fp = '', used = 0, now = Date.now() } = {}) {
  const l = load(), p = l.out[id], fresh = !p || (fp && p.fp !== fp); const strikes = fresh ? 1 : now >= p.until ? p.strikes + 1 : p.strikes;   // ten parallel failures are one strike
  const L = LADDER[kind] || LADDER.down; const wait = L[Math.min(strikes, L.length) - 1];
  l.out[id] = { kind, why, strikes, since: fresh ? now : p.since, until: until || (fresh || now >= p.until || p.kind !== kind ? now + wait : p.until), stated, fp };
  if (kind === 'quota' && used >= 5) l.learned[id] = { req: used, at: now };   // the real daily allowance: slow down before it next time
  save(l); return l.out[id];
}
export function unblock(id) { const l = load(); let hit = false; for (const k of Object.keys(l.out)) if (k === id) { delete l.out[k]; hit = true; } if (hit) save(l); }
// null = use it. {due:true} = its pause is over but it must first pass a recovery test (long outages only).
export function blocked(id, { fp = '', now = Date.now(), l = load() } = {}) {
  const e = l.out[id]; if (!e || (fp && e.fp && e.fp !== fp)) return null;   // a new key starts clean
  if (now < e.until) return { ...e, mins: Math.ceil((e.until - now) / MIN) }; return LONG.has(e.kind) ? { ...e, due: true, mins: 0 } : null;
}
export function lease(id, ms = 5 * MIN) { const l = load(), e = l.out[id]; if (!e) return true; const now = Date.now(); if (e.testing > now) return false; e.testing = now + ms; save(l); return true; }   // one process tests, not all of them
export const learnedCap = (id) => { const x = load().learned[id]; return x && Date.now() - x.at < 30 * D ? x.req : null; };
export const foundModels = (id) => { const x = load().models[id]; return x && Date.now() - x.at < 7 * D ? x.ids : []; };
export function saveModels(id, ids) { const l = load(); l.models[id] = { ids, at: Date.now() }; save(l); }
export const allLimits = () => load().out;
export const human = (ms) => ms < H ? `${Math.max(1, Math.round(ms / MIN))} min` : ms < 2 * D ? `${Math.round(ms / H)} h` : `${Math.round(ms / D)} days`;
