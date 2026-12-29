// Reuse instead of piling up: which open tab can serve a tab_new, and which browser is the user's usual one.
// (History: 115 tabs opened, 40 closed, 51 of them on a site the same agent already had open.)
import path from 'node:path'; import { STATE, readJson, writeJson } from './state.mjs';
const TABS = () => path.join(STATE, 'tabs.json'), SEEN = () => path.join(STATE, 'browsers.json');
const key = (b, id) => `${b || ''}|${id}`;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
export const IDLE_MS = 15000;   // sub-agents share one server process: a tab used this recently may be another one's
export function claim(browser, id, url = '') {
  const all = readJson(TABS(), {}), now = Date.now(); for (const [k, v] of Object.entries(all)) if (now - v.t > 7 * 864e5) delete all[k];
  all[key(browser, id)] = { pid: process.pid, host: hostOf(url), t: now }; writeJson(TABS(), all);
}
export function release(browser, id) { const all = readJson(TABS(), {}); if (all[key(browser, id)]) { delete all[key(browser, id)]; writeJson(TABS(), all); } }
const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };
const plain = (u) => { try { const x = new URL(u); return x.origin + x.pathname.replace(/\/$/, '') + x.search + (/^#[!/]/.test(x.hash) ? x.hash : ''); } catch { return String(u); } };   // "#/route" is a page, "#section" is not
// tabs: [{tabId, url}] -> { tab, how: 'same' (use as it is) | 'navigate' } or null. Only tabs that agents opened are ever taken.
export function pickReuse(tabs, url, { browser = '', lastUsed = new Map(), pid = process.pid, now = Date.now() } = {}) {
  const all = readJson(TABS(), {}); const c = [];
  for (const t of tabs || []) { const o = all[key(browser, t.tabId)]; if (!o) continue; const mine = o.pid === pid, left = !mine && !alive(o.pid);
    if (!mine && !left) continue;                                   // another agent is working in it
    if (left && o.host && o.host !== hostOf(t.url)) continue;       // ids start again after a browser restart: this is a different tab, or the user moved on in it
    const idle = !mine || now - (lastUsed.get(t.tabId) || o.t) >= IDLE_MS; const same = plain(t.url) === plain(url);
    if (same) c.push({ tab: t, how: 'same', rank: mine ? 0 : 1 }); else if (idle && (hostOf(t.url) === hostOf(url) || t.url === 'about:blank')) c.push({ tab: t, how: 'navigate', rank: mine ? 2 : 3 }); }
  return c.sort((a, b) => a.rank - b.rank)[0] || null;
}
export function abandoned(tabs, browser) { const all = readJson(TABS(), {}); return (tabs || []).filter(t => { const o = all[key(browser, t.tabId)]; return o && !alive(o.pid) && o.host === hostOf(t.url); }).map(t => t.tabId); }
// The browser used in most sessions wins over one that just appeared (a temporary test profile pairs itself too).
export function sawBrowser(id) { const s = readJson(SEEN(), {}); s[id] = { n: (s[id]?.n || 0) + 1, t: Date.now() }; writeJson(SEEN(), s); }
export function usualBrowser(ids) { const s = readJson(SEEN(), {}); const r = ids.filter(i => s[i]).sort((a, b) => s[b].n - s[a].n); return r.length && (r.length === 1 ? s[r[0]].n >= 3 : s[r[0]].n >= 3 * s[r[1]].n) ? r[0] : null; }
