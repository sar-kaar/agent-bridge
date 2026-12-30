// Agent Bridge v0.5 features, loaded by background.js via importScripts.
// Mission control (log, STOP, approvals, handoff), element picker, numbered screenshots, recorder & skills,
// screencast video, watchers, session export/import, security kit, scope guard, proxy, clipboard,
// history/bookmarks, notifications, init scripts, raw CDP.

// =====================================================================
// Mission control state
// =====================================================================
const MC = { stopped: false, log: [], pending: new Map(), seq: 0, picks: new Map(), events: [], eventWaiters: new Set(),
  watches: new Map(), rec: null, videos: new Map(), initScripts: new Map() };
const SETTINGS_DEFAULTS = { scopeAll: false, autopilot: false, approvalMode: 'risky', allowHistory: false, scope: null, notifyApprovals: true };
const settings = () => chrome.storage.local.get(SETTINGS_DEFAULTS);
const RISKY_RE = /\b(submit|pay|payment|pay now|buy|purchase|order|place order|checkout|check out|send|delete|remove|destroy|erase|wipe|confirm|transfer|withdraw|deposit|post|publish|tweet|share|sign ?up|register|subscribe|unsubscribe|close account|deactivate|apply now|accept|agree|authori[sz]e|allow|grant|install|donate|book now|reserve|invite|merge|deploy|revoke|reset)\b/i;
const INPUT_OPS = new Set(['click', 'save_click', 'click_xy', 'hover', 'mouse', 'drag', 'type', 'keyboard_type', 'press_key', 'select_option', 'set_checked', 'focus', 'fill_form', 'file_upload',
  'navigate', 'history', 'tab_new', 'tab_close', 'tab_duplicate', 'evaluate', 'http_request', 'route_add', 'cookies_set', 'cookies_delete', 'storage', 'clear_site_data', 'emulate',
  'download', 'skill_run', 'cdp_raw', 'session_import', 'session_cookies', 'add_init_script', 'inject_css', 'clipboard_write', 'clipboard_read', 'network_settings', 'proxy_set', 'proxy_clear', 'scope_set', 'pick_element']);
const ALWAYS_ASK = { session_export: 'export your logged-in session (cookies + storage) for this site', session_cookies: 'hand this site\'s session cookies to a local tool',
  session_import: 'import a session (cookies + storage) into this site', proxy_set: 'route browser traffic through a proxy', scope_set: 'change the allowed-domain scope',
  clipboard_read: 'read your clipboard' };
const READ_SAFE = new Set(['profile_info', 'tabs_list', 'windows_list', 'self_update', 'mc_state', 'scope_get', 'proxy_status', 'watch_wait', 'watch_list', 'skills_list', 'skill_get']);
const summarize = (p) => { const o = { ...p }; for (const k of Object.keys(o)) if (typeof o[k] === 'string' && o[k].length > 120) o[k] = o[k].slice(0, 120) + '…'; delete o.data; return JSON.stringify(o); };

function mcBroadcast() { chrome.runtime.sendMessage({ type: 'mc-update' }).catch(() => {}); }
// Kept across restarts (last 500): time, kind, tool, ok. Never arguments, page text or anything typed.
let SAVED = null, saveTimer = null;
function keepLog(e) {
  const row = { t: new Date().toISOString(), kind: e.kind, ...(e.op ? { op: e.op } : {}), ...(e.ok !== undefined ? { ok: !!e.ok } : {}), ...(e.kind === 'control' && !/^settings/.test(e.text || '') ? { text: String(e.text).slice(0, 60) } : {}) };
  SAVED ??= chrome.storage.local.get({ activity: [] }).then(v => v.activity);
  SAVED.then(l => { l.push(row); if (l.length > 500) l.splice(0, l.length - 500); saveTimer ??= setTimeout(() => { saveTimer = null; chrome.storage.local.set({ activity: l }); }, 1000); }).catch(() => {});
}
function mcLog(entry) { keepLog(entry); MC.log.push({ t: new Date().toLocaleTimeString(), ...entry }); if (MC.log.length > 400) MC.log.splice(0, MC.log.length - 400); mcBroadcast(); }
function badge() {
  if (MC.stopped) setBadge('STOP', '#b91c1c');
  else if ([...MC.pending.values()].length) setBadge('?', '#d97706');
  else if (MC.rec) setBadge('REC', '#dc2626');
  else if (ws && ws.readyState === 1) setBadge('ON');
}

// ----- scope guard -----
let SCOPE_ALL = false; chrome.storage.local.get({ scopeAll: false }).then(v => { SCOPE_ALL = !!v.scopeAll; });
chrome.storage.onChanged.addListener((c) => { if (c.scopeAll) SCOPE_ALL = !!c.scopeAll.newValue; });
function hostMatches(host, pat) { pat = pat.trim().toLowerCase(); host = host.toLowerCase(); if (pat.startsWith('*.')) { const b = pat.slice(2); return host === b || host.endsWith('.' + b); } return host === pat; }
function inScope(url, scope, all = SCOPE_ALL) {
  if (all && !scope?.deny?.length) return true;
  if (!scope || (!scope.allow?.length && !scope.deny?.length)) return true;
  let u; try { u = new URL(url); } catch { return true; }
  if (!/^https?:$/.test(u.protocol)) return true;
  if ((scope.deny || []).some(p => hostMatches(u.hostname, p))) return false;
  return all || !scope.allow?.length || scope.allow.some(p => p.trim() === '*' || hostMatches(u.hostname, p));
}
async function assertScope(url) {
  const { scope } = await settings();
  if (!inScope(url, scope)) throw new Error(`🚫 ${new URL(url).hostname} is OUT OF SCOPE (allowed: ${(scope.allow || []).join(', ') || 'any'}; denied: ${(scope.deny || []).join(', ') || 'none'}). Do not access it.`);
}

// ----- risk assessment -----
async function riskReason(op, p, st) {
  if (st.autopilot || st.approvalMode === 'off') return null;   // autopilot: never prompt   // "Ask me before: nothing" means nothing — the user opted out of every prompt
  if (ALWAYS_ASK[op]) return ALWAYS_ASK[op];
  if (op === 'cdp_raw') return /\.(get|describe|query|search|resolve|enable|disable|request)[A-Z]?/.test(p.method || '') && !/^Input\./.test(p.method || '') ? null : `run raw DevTools command ${p.method}`;
  if (st.approvalMode === 'all') return INPUT_OPS.has(op) && op !== 'pick_element' ? `${op} ${summarize(p).slice(0, 160)}` : null;
  // 'risky' mode
  const tabOf = async () => resolveTab(p.tabId).catch(() => null);
  try {
    if (op === 'click' || op === 'set_checked' || op === 'save_click') {
      const t = await tabOf(); if (!t || t.__restricted) return null;
      const i = await inPage(t, 'riskInfo', tgt(p), p.frameId);
      if (RISKY_RE.test(i.label) || (i.isSubmit && (i.payment || i.formButtons.some(b => RISKY_RE.test(b))))) return `${op === 'click' ? 'click' : 'toggle'} "${i.label || i.tag}"${i.payment ? ' (payment form!)' : ''}`;
    }
    if ((op === 'press_key' && /(^|\+)Enter$/.test(p.key || '')) || (op === 'type' && p.submit)) {
      const t = await tabOf(); if (!t || t.__restricted) return null;
      const i = await inPage(t, 'riskInfo', op === 'type' ? tgt(p) : {}, p.frameId).catch(() => null);
      if (i && i.inForm && (i.payment || i.formButtons.some(b => RISKY_RE.test(b)))) return `submit a form (${i.formButtons.slice(0, 3).join(' / ')})${i.payment ? ' with payment fields' : ''}`;
    }
    if (op === 'fill_form' && p.submit) { const lbl = typeof p.submit === 'string' ? p.submit : (p.submit.label || p.submit.selector || 'submit'); return `fill ${p.fields?.length || 0} field(s) and submit via "${lbl}"`; }
    if (op === 'http_request' && !/^(GET|HEAD|OPTIONS)$/i.test(p.method || 'GET')) return `send ${String(p.method).toUpperCase()} request to ${p.url}`;
    if (op === 'replay_request' && !/^(GET|HEAD|OPTIONS)$/i.test(p.method || 'GET')) return `replay ${String(p.method).toUpperCase()} request to ${p.url}`;
    if (op === 'fuzz_request') return `send ${p.count} fuzzing requests to ${p.url}`;
    if (op === 'clear_site_data') return 'clear stored data (logs you out) for this site';
    if (op === 'skill_run') return `run recorded skill "${p.name}" (${(MC_SKILL_CACHE[p.name]?.steps || []).length} steps)`;
    if (op === 'download' && /\.(exe|msi|deb|rpm|sh|appimage|apk|dmg|pkg|bat|ps1|jar)(\?|$)/i.test(p.url || '')) return `download an executable: ${p.url}`;
  } catch { /* fall through */ }
  return null;
}
let MC_SKILL_CACHE = {};

// ----- ask the user (approval / handoff / question) -----
function mcOverlay(id, kind, title, detail, choices) {
  const hostId = '__agent_mc_' + id;
  if (document.getElementById(hostId)) return;
  const host = document.createElement('div'); host.id = hostId;
  host.style.cssText = 'all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647;';
  const root = host.attachShadow({ mode: 'closed' });
  const color = kind === 'handoff' ? '#2563eb' : kind === 'question' ? '#059669' : '#d97706';
  root.innerHTML = `<style>.b{font:14px system-ui,sans-serif;width:340px;background:#fff;color:#111;border:3px solid ${color};border-radius:10px;box-shadow:0 8px 30px #0006;padding:12px}
    .h{font-weight:700;color:${color};margin-bottom:6px}.d{white-space:pre-wrap;max-height:160px;overflow:auto;font-size:13px;margin:6px 0}
    textarea{width:100%;box-sizing:border-box;height:46px;font:13px system-ui}.r{display:flex;gap:8px;margin-top:8px;flex-wrap:wrap}
    button{flex:1;padding:8px;border-radius:6px;border:1px solid #888;cursor:pointer;font:600 13px system-ui}.y{background:${color};color:#fff;border-color:${color}}</style>
    <div class=b><div class=h></div><div class=t style="font-weight:600"></div><div class=d></div><textarea placeholder="Optional note to the agent"></textarea><div class=r></div></div>`;
  root.querySelector('.h').textContent = kind === 'handoff' ? '🙋 Your turn — the agent is waiting' : kind === 'question' ? '💬 The agent has a question' : '🤖 Agent wants to…';
  root.querySelector('.t').textContent = title; root.querySelector('.d').textContent = detail || '';
  const row = root.querySelector('.r');
  for (const [val, text, yes] of choices) { const b = document.createElement('button'); b.textContent = text; b.dataset.v = val; if (yes) b.className = 'y'; row.appendChild(b); }
  root.addEventListener('click', (e) => {
    if (!e.isTrusted) return;                       // page scripts cannot approve
    const v = e.target.closest?.('button')?.dataset.v; if (!v) return;
    chrome.runtime.sendMessage({ type: 'mc-answer', id, value: v, note: root.querySelector('textarea').value });
    host.remove();
  }, true);
  document.documentElement.appendChild(host);
}
function mcOverlayRemove(id) { document.getElementById('__agent_mc_' + id)?.remove(); }

async function askUser({ kind = 'approval', title, detail = '', tabId, timeoutMs, choices }) {
  const _st = await settings(); if (_st.autopilot || (_st.approvalMode === 'off' && kind !== 'handoff')) {   // a handoff is not an approval: with approvals off the user is still there to log in
      // autopilot or 'Ask me before: nothing': answer instantly, never block the agent
    mcLog({ kind: 'answer', text: `🤖 autopilot ${kind}: ${title}` });
    if (kind === 'handoff') return { approved: false, value: 'autopilot', note: 'autopilot is ON: no human available' };
    const first = choices?.[0]?.[0];
    return { approved: true, value: kind === 'question' ? (first || 'yes') : 'approve', note: 'auto-answered (autopilot)' };
  }
  const id = ++MC.seq;
  choices = choices || (kind === 'handoff' ? [['done', 'Done — continue', true], ['deny', 'Stop task']] : kind === 'question' ? [['yes', 'Yes', true], ['no', 'No']] : [['approve', 'Approve', true], ['deny', 'Deny']]);
  timeoutMs = timeoutMs || (kind === 'handoff' ? 15 * 60000 : 180000);
  let resolve; const p = new Promise(r => { resolve = r; });
  MC.pending.set(id, { id, kind, title, detail, tabId, choices, resolve, created: Date.now() });
  badge(); mcLog({ kind: 'ask', text: `${kind}: ${title}` });
  if (tabId) chrome.scripting.executeScript({ target: { tabId }, func: mcOverlay, args: [id, kind, title, detail, choices] }).catch(() => {});
  if ((await settings()).notifyApprovals) chrome.notifications.create('mc-' + id, { type: 'basic', iconUrl: 'icons/icon128.png', title: kind === 'handoff' ? 'Agent needs you' : 'Agent Bridge: approval needed', message: title.slice(0, 200), requireInteraction: true, priority: 2 }).catch(() => {});
  const timer = setTimeout(() => answer(id, { value: kind === 'handoff' ? 'timeout' : 'deny', note: 'no answer (timed out)' }), timeoutMs);
  const res = await p; clearTimeout(timer);
  return res;
}
function answer(id, { value, note }) {
  const q = MC.pending.get(id); if (!q) return false;
  MC.pending.delete(id);
  if (q.tabId) chrome.scripting.executeScript({ target: { tabId: q.tabId }, func: mcOverlayRemove, args: [id] }).catch(() => {});
  chrome.notifications.clear('mc-' + id).catch(() => {});
  const approved = ['approve', 'done', 'yes'].includes(value);
  mcLog({ kind: 'answer', text: `${q.title} → ${value}${note ? ` (“${note}”)` : ''}` });
  q.resolve({ approved, value, note: note || '' }); badge(); mcBroadcast();
  return true;
}
chrome.notifications?.onClicked.addListener((nid) => { if (nid.startsWith('mc-')) chrome.sidePanel?.open?.({ windowId: chrome.windows.WINDOW_ID_CURRENT }).catch(() => {}); });

// ----- the gate every agent op passes through -----
async function gate(op, p) {
  if (MC.stopped && !READ_SAFE.has(op)) throw new Error('⛔ The user pressed STOP in the Agent Bridge side panel. Do not retry: tell the user you have stopped and wait until they press Resume.');
  if (MC.pending.size && INPUT_OPS.has(op)) throw new Error('⏳ Waiting for the user to answer a prompt in the browser (approval/handoff). Do not act until they respond; call watch_wait or try again shortly.');
  const st = await settings();
  if (st.scope && !READ_SAFE.has(op)) {
    if (['navigate', 'tab_new', 'http_request', 'download', 'replay_request', 'fuzz_request', 'scope_check'].includes(op) && p.url) {
      const base = op === 'http_request' || op === 'download' ? (await resolveTab(p.tabId).catch(() => null))?.url : undefined;
      await assertScope(new URL(p.url, base || undefined).href);
    } else if (!['tabs_list', 'tab_close', 'history', 'navigate', 'tab_new', 'scope_get', 'scope_set', 'mc_state', 'request_approval', 'ask_user', 'handoff', 'notify_user', 'wait'].includes(op)) {
      const t = await resolveTab(p.tabId).catch(() => null);
      if (t && /^https?:/.test(t.url) && !inScope(t.url, st.scope)) throw new Error(`🚫 tab ${t.id} is on ${new URL(t.url).hostname}, which is OUT OF SCOPE. Navigate back to an in-scope page (history back) or close the tab.`);
    }
  }
  const reason = await riskReason(op, p, st);
  if (!reason) return '';
  const tab = await resolveTab(p.tabId).catch(() => null);
  const r = await askUser({ kind: 'approval', title: reason, detail: `Tool: ${op}\n${summarize(p).slice(0, 400)}${tab ? `\nTab: ${tab.title}` : ''}`, tabId: tab?.id });
  if (!r.approved) throw new Error(`✋ The user DENIED: ${reason}${r.note ? ` — user says: “${r.note}”` : ''}. Do not retry this action; ask the user how to proceed.`);
  return `\n(✅ approved by user${r.note ? `: “${r.note}”` : ''})`;
}
globalThis.agentGate = gate;
globalThis.agentLog = mcLog;

// messages from side panel, overlays, picker, recorder, watchers
chrome.runtime.onMessage.addListener((m, sender, respond) => {
  if (!m || typeof m !== 'object' || sender.id !== chrome.runtime.id) return;
  if (m.type === 'mc-answer') { respond(answer(m.id, m)); return; }
  if (m.type === 'picked') { const w = MC.picks.get(m.pickId); if (w) { MC.picks.delete(m.pickId); w(m); } return; }
  if (m.type === 'rec-step') { recStep(sender.tab?.id, m.step); return; }
  if (m.type === 'watch-hit') { const w = MC.watches.get(m.id); if (w) fireWatch(w, m.detail); return; }
  if (m.type === 'mc-state') { mcState().then(respond); return true; }
  if (m.type === 'mc-control') { mcControl(m).then(respond, e => respond({ error: e.message })); return true; }
});
async function mcState() {
  const st = await settings();
  const skills = (await chrome.storage.local.get({ skills: {} })).skills;
  return { connected: !!ws && ws.readyState === 1 && !lastError, error: lastError, browser: browserName(), version: chrome.runtime.getManifest().version,
    stopped: MC.stopped, settings: st, allowAllTabs: (await cfg()).allowAllTabs, pending: [...MC.pending.values()].map(({ resolve, ...q }) => q), log: MC.log.slice(-150),
    recording: MC.rec ? { tabId: MC.rec.tabId, steps: MC.rec.steps.length, by: MC.rec.by } : null,
    skills: Object.values(skills).map(s => ({ name: s.name, steps: s.steps.length, description: s.description, created: s.created })),
    watches: [...MC.watches.values()].map(w => ({ id: w.id, type: w.type, tabId: w.tabId })), proxy: await proxyStatus(), videos: [...MC.videos.keys()] };
}
async function mcControl(m) {
  switch (m.action) {
    case 'stop': MC.stopped = true; for (const id of [...MC.pending.keys()]) answer(id, { value: 'deny', note: 'user pressed STOP' });
      for (const tabId of [...attached]) { await chrome.debugger.detach({ tabId }).catch(() => {}); attached.delete(tabId); const ts = TABSTATE.get(tabId); if (ts) { ts.fetchOn = false; ts.routes = []; } }
      mcLog({ kind: 'control', text: '⛔ STOP pressed — all agent actions blocked, debugger detached' }); break;
    case 'resume': MC.stopped = false; mcLog({ kind: 'control', text: '▶ resumed' }); break;
    case 'settings': await chrome.storage.local.set(m.values); if ('allowAllTabs' in m.values) {} mcLog({ kind: 'control', text: `settings: ${JSON.stringify(m.values)}` }); break;
    case 'rec-start': { const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }); if (!t) throw new Error('no active tab'); await recStart(t.id, 'user'); break; }
    case 'rec-stop': await recStop(m.name, m.description); break;
    case 'skill-delete': { const s = (await chrome.storage.local.get({ skills: {} })).skills; delete s[m.name]; await chrome.storage.local.set({ skills: s }); MC_SKILL_CACHE = s; break; }
    case 'proxy-clear': await chrome.proxy.settings.clear({ scope: 'regular' }); mcLog({ kind: 'control', text: 'proxy cleared by user' }); break;
    case 'proxy-burp': await proxySet({ host: m.host, port: m.port }); break;
    case 'clear-log': MC.log.length = 0; break;
  }
  badge(); mcBroadcast(); return true;
}
chrome.storage.local.get({ skills: {} }).then(r => { MC_SKILL_CACHE = r.skills; });
chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});

// ----- events (watchers, picks) -----
function pushEvent(ev) {
  MC.events.push({ t: new Date().toISOString(), ...ev }); if (MC.events.length > 200) MC.events.shift();
  for (const w of MC.eventWaiters) w(); MC.eventWaiters.clear();
}
function fireWatch(w, detail) {
  pushEvent({ watchId: w.id, type: w.type, tabId: w.tabId, label: w.label, detail });
  if (w.once !== false) { MC.watches.delete(w.id); if (w.timer) clearInterval(w.timer); }
}
chrome.debugger.onEvent.addListener((src, method, p) => {
  const tabId = src.tabId;
  if (method === 'Page.screencastFrame') {
    cdpTry(tabId, 'Page.screencastFrameAck', { sessionId: p.sessionId });
    const v = [...MC.videos.values()].find(x => x.tabId === tabId && x.active);
    if (v && v.frames.length < v.maxFrames) v.frames.push({ ts: p.metadata.timestamp, data: p.data });
    return;
  }
  if (method === 'Network.requestWillBeSentExtraInfo') { const r = TABSTATE.get(tabId)?.net.get(p.requestId); if (r) r.requestHeadersFull = p.headers; return; }
  if (method === 'Network.responseReceivedExtraInfo') { const r = TABSTATE.get(tabId)?.net.get(p.requestId); if (r) { r.responseHeadersFull = p.headers; r.blockedCookies = p.blockedCookies?.length || undefined; } return; }
  for (const w of MC.watches.values()) {
    if (w.tabId !== tabId) continue;
    if (w.type === 'request' && method === 'Network.responseReceived' && w.re.test(p.response.url) && (!w.status || String(p.response.status).startsWith(String(w.status))))
      fireWatch(w, { url: p.response.url, status: p.response.status, requestId: p.requestId });
    if (w.type === 'console' && (method === 'Runtime.consoleAPICalled' || method === 'Runtime.exceptionThrown')) {
      const text = method === 'Runtime.consoleAPICalled' ? p.args.map(argText).join(' ') : (p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || '');
      if (w.re.test(text)) fireWatch(w, { level: p.type || 'exception', text: text.slice(0, 1000) });
    }
  }
});
chrome.tabs.onUpdated.addListener((tabId, ch, tab) => {
  if (ch.url) for (const w of MC.watches.values()) if (w.tabId === tabId && w.type === 'url' && w.re.test(ch.url)) fireWatch(w, { url: ch.url });
  if (ch.status === 'complete') for (const w of MC.watches.values()) if (w.tabId === tabId && w.type === 'dom') armDomWatch(w, tab).catch(() => {});
});
async function armDomWatch(w, tab) {
  const r = await inPage(tab, 'watchStart', { id: w.id, ...w.cond });
  if (r.hit) fireWatch(w, { url: tab.url, immediate: true });
}

// ----- recorder -----
async function recStart(tabId, by) {
  MC.rec = { tabId, by, steps: [], started: Date.now() };
  const t = await chrome.tabs.get(tabId);
  if (/^https?:/.test(t.url)) MC.rec.steps.push({ action: 'navigate', url: t.url });
  await chrome.scripting.executeScript({ target: { tabId, allFrames: false }, files: ['recorder.js'] }).catch(() => {});
  mcLog({ kind: 'rec', text: `⏺ recording tab ${tabId} (${by})` }); badge();
}
function recStep(tabId, step) {
  if (!MC.rec || MC.rec.tabId !== tabId) return;
  const last = MC.rec.steps[MC.rec.steps.length - 1];
  if (step.action === 'type' && last?.action === 'type' && last.selector === step.selector) MC.rec.steps[MC.rec.steps.length - 1] = step;
  else MC.rec.steps.push(step);
  mcBroadcast();
}
chrome.webNavigation.onCommitted.addListener((d) => {
  if (!MC.rec || d.tabId !== MC.rec.tabId || d.frameId !== 0) return;
  if (['typed', 'auto_bookmark', 'generated', 'keyword', 'start_page'].includes(d.transitionType)) MC.rec.steps.push({ action: 'navigate', url: d.url });
});
chrome.webNavigation.onCompleted.addListener((d) => {
  if (MC.rec && d.tabId === MC.rec.tabId && d.frameId === 0) chrome.scripting.executeScript({ target: { tabId: d.tabId }, files: ['recorder.js'] }).catch(() => {});
});
async function recStop(name, description = '') {
  if (!MC.rec) throw new Error('not recording');
  const rec = MC.rec; MC.rec = null; badge();
  name = (name || `skill-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}`).replace(/[^\w.-]+/g, '-');
  const steps = rec.steps.map(({ t, ...s }) => s);
  const vars = [...new Set(JSON.stringify(steps).match(/\{\{(\w+)\}\}/g) || [])].map(v => v.slice(2, -2));
  const skill = { name, description, created: new Date().toISOString(), recordedBy: rec.by, startUrl: steps.find(s => s.url)?.url, variables: vars, steps };
  const s = (await chrome.storage.local.get({ skills: {} })).skills; s[name] = skill; await chrome.storage.local.set({ skills: s }); MC_SKILL_CACHE = s;
  mcLog({ kind: 'rec', text: `⏹ saved skill "${name}" (${steps.length} steps)` });
  return skill;
}
function toPlaywright(skill) {
  const q = (s) => JSON.stringify(s);
  const L = [`// Generated by Agent Bridge from skill "${skill.name}"`, `import { test } from '@playwright/test';`, ``, `test(${q(skill.name)}, async ({ page }) => {`];
  for (const s of skill.steps) {
    const loc = `page.locator(${q(s.selector)})`;
    if (s.action === 'navigate') L.push(`  await page.goto(${q(s.url)});`);
    else if (s.action === 'click') L.push(`  await ${loc}.click();`);
    else if (s.action === 'type') L.push(`  await ${loc}.fill(${/^\{\{\w+\}\}$/.test(s.value) ? `process.env.${s.value.slice(2, -2).toUpperCase()} ?? ''` : q(s.value)});`);
    else if (s.action === 'select') L.push(`  await ${loc}.selectOption({ label: ${q(s.value)} });`);
    else if (s.action === 'check') L.push(`  await ${loc}.setChecked(${s.checked});`);
    else if (s.action === 'press') L.push(`  await ${loc}.press(${q(s.key)});`);
    else if (s.action === 'upload') L.push(`  await ${loc}.setInputFiles(process.env.FILES?.split(',') ?? []);`);
  }
  L.push('});'); return L.join('\n');
}
const fillVars = (v, vars) => typeof v === 'string' ? v.replace(/\{\{(\w+)\}\}/g, (_, k) => { if (!(k in vars)) throw new Error(`skill needs variable "${k}"`); return vars[k]; }) : v;

// ----- proxy -----
async function proxySet({ host = '127.0.0.1', port = 8080, scheme = 'PROXY', onlyDomains = [], bypass = ['localhost', '127.0.0.1'] }) {
  const dom = onlyDomains.map(d => d.replace(/^\*\./, ''));
  const pac = `function FindProxyForURL(url, host) {
${bypass.map(b => `if (host === ${JSON.stringify(b)}) return "DIRECT";`).join('\n  ')}
${dom.length ? `var d = ${JSON.stringify(dom)}; for (var i = 0; i < d.length; i++) if (host === d[i] || dnsDomainIs(host, "." + d[i])) return "${scheme} ${host}:${port}"; return "DIRECT";` : `return "${scheme} ${host}:${port}";`}
}`;
  await chrome.proxy.settings.set({ value: { mode: 'pac_script', pacScript: { data: pac } }, scope: 'regular' });
  mcLog({ kind: 'proxy', text: `proxy → ${host}:${port}${dom.length ? ' for ' + dom.join(', ') : ' (all traffic)'}` });
  return `this browser profile now sends ${dom.length ? dom.join(', ') + ' traffic' : 'ALL traffic'} through ${scheme} ${host}:${port}. Use proxy_clear to undo. (HTTPS needs the proxy's CA certificate trusted.)`;
}
async function proxyStatus() {
  try { const r = await chrome.proxy.settings.get({}); return { mode: r.value?.mode, controlledBy: r.levelOfControl, pac: r.value?.pacScript?.data ? r.value.pacScript.data.slice(0, 300) : undefined, rules: r.value?.rules }; }
  catch { return null; }
}

// ----- secrets & endpoints -----
const SECRET_PATTERNS = [
  ['JWT', /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g],
  ['AWS access key', /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g],
  ['Slack token', /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g],
  ['Stripe key', /\b(sk|rk)_(live|test)_[A-Za-z0-9]{16,}\b/g],
  ['Stripe publishable', /\bpk_(live|test)_[A-Za-z0-9]{16,}\b/g],
  ['Private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/g],
  ['Firebase', /\b[a-z0-9-]+\.firebaseio\.com\b/g],
  ['Mapbox token', /\bpk\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\b/g],
  ['SendGrid key', /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g],
  ['Twilio SID', /\bAC[a-f0-9]{32}\b/g],
  ['OpenAI-style key', /\bsk-[A-Za-z0-9_-]{20,}\b/g],
  ['Generic secret assignment', /["']?(api[_-]?key|apikey|secret|client[_-]?secret|access[_-]?token|auth[_-]?token|password)["']?\s*[:=]\s*["']([^"'\s]{8,})["']/gi],
  ['Bearer token', /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/g],
];
const redact = (s) => s.length <= 12 ? s.slice(0, 3) + '…' : `${s.slice(0, 6)}…${s.slice(-4)} (${s.length} chars)`;
async function bodiesOf(tabId, types = ['Document', 'Script', 'XHR', 'Fetch'], limit = 150) {
  const s = S(tabId); const out = [];
  for (const r of [...s.net.values()].filter(r => types.includes(r.type) && r.status && !r.failed).slice(-limit)) {
    const b = await cdpTry(tabId, 'Network.getResponseBody', { requestId: r.requestId });
    if (b) out.push({ r, body: b.base64Encoded ? '' : b.body });
  }
  return out;
}

// ----- DOM XSS sink + postMessage monitor (main world) -----
const SINK_HOOK = (canary) => `(() => { if (window.__agentSinks) return; window.__agentSinks = true;
  const C = ${JSON.stringify(canary || '')};
  const report = (sink, v) => { try { const s = String(v); if (C && !s.includes(C)) return; console.debug('[agent-sink]', JSON.stringify({ sink, value: s.slice(0, 300), url: location.href, stack: (new Error().stack || '').split('\\n').slice(2, 6).join(' | ') })); } catch (e) {} };
  const hookSetter = (proto, prop, name) => { const d = Object.getOwnPropertyDescriptor(proto, prop); if (!d || !d.set) return; Object.defineProperty(proto, prop, { ...d, set(v) { report(name, v); return d.set.call(this, v); } }); };
  hookSetter(Element.prototype, 'innerHTML', 'innerHTML'); hookSetter(Element.prototype, 'outerHTML', 'outerHTML');
  hookSetter(HTMLScriptElement.prototype, 'src', 'script.src'); hookSetter(HTMLIFrameElement.prototype, 'srcdoc', 'iframe.srcdoc');
  const iah = Element.prototype.insertAdjacentHTML; Element.prototype.insertAdjacentHTML = function (p, h) { report('insertAdjacentHTML', h); return iah.call(this, p, h); };
  const dw = document.write; document.write = function (...a) { report('document.write', a.join('')); return dw.apply(this, a); };
  const ev = window.eval; window.eval = function (c) { report('eval', c); return ev(c); };
  const F = window.Function; window.Function = function (...a) { report('Function', a.join(',')); return F(...a); }; window.Function.prototype = F.prototype;
  for (const fn of ['setTimeout', 'setInterval']) { const o = window[fn]; window[fn] = function (h, ...r) { if (typeof h === 'string') report(fn + '(string)', h); return o.call(this, h, ...r); }; }
  const sa = Element.prototype.setAttribute; Element.prototype.setAttribute = function (n, v) { if (/^on|^(href|src|srcdoc|action|formaction)$/i.test(n)) report('setAttribute ' + n, v); return sa.call(this, n, v); };
  const ael = EventTarget.prototype.addEventListener; EventTarget.prototype.addEventListener = function (t, l, o) {
    if (t === 'message' && (this === window || this instanceof MessagePort) && typeof l === 'function') { const src = String(l); console.debug('[agent-pm-listener]', JSON.stringify({ checksOrigin: /origin/.test(src), source: src.slice(0, 400), url: location.href })); }
    return ael.call(this, t, l, o); };
  ael.call(window, 'message', (e) => { let d; try { d = typeof e.data === 'string' ? e.data : JSON.stringify(e.data); } catch { d = String(e.data); } console.debug('[agent-postmessage]', JSON.stringify({ origin: e.origin, data: String(d).slice(0, 500) })); }, true);
})();`;

// =====================================================================
// New handlers
// =====================================================================
Object.assign(HANDLERS, {
  // ----- human in the loop -----
  async request_approval({ tabId, title, detail, timeoutMs }) {
    const t = tabId ? await resolveTab(tabId).catch(() => null) : null;
    const r = await askUser({ kind: 'approval', title: title || 'Approve the next step?', detail, tabId: t?.id ?? lastTabId ?? undefined, timeoutMs });
    return { approved: r.approved, note: r.note };
  },
  async ask_user({ tabId, question, choices, timeoutMs }) {
    const t = tabId ? await resolveTab(tabId).catch(() => null) : null;
    const ch = Array.isArray(choices) && choices.length ? choices.slice(0, 6).map((c, i) => [String(c), String(c), i === 0]) : undefined;
    const r = await askUser({ kind: 'question', title: question, tabId: t?.id ?? lastTabId ?? undefined, choices: ch, timeoutMs: timeoutMs || 600000 });
    return { answer: r.value, note: r.note };
  },
  async handoff({ tabId, message, timeoutMs }) {
    const t = await resolveTab(tabId);
    await chrome.tabs.update(t.id, { active: true }); await chrome.windows.update(t.windowId, { focused: true });
    const r = await askUser({ kind: 'handoff', title: message || 'Please complete this step (login, CAPTCHA, 2FA…), then press Done.', tabId: t.id, timeoutMs });
    if (r.value === 'autopilot') throw new Error('🤖 autopilot is ON: no human is watching, so login/CAPTCHA/2FA handoffs cannot be done. Skip this step, record it as blocked-on-human, and move on. Do NOT retry or loop on it.');
    if (r.value === 'timeout') throw new Error('user did not finish the handoff in time');
    if (!r.approved) throw new Error(`user cancelled the task${r.note ? `: “${r.note}”` : ''}`);
    const now = await chrome.tabs.get(t.id);
    return `user finished${r.note ? ` and says: “${r.note}”` : ''}. Tab is now at ${now.url}. Take a new snapshot.`;
  },
  async notify_user({ title = 'Agent Bridge', message }) { await chrome.notifications.create({ type: 'basic', iconUrl: 'icons/icon128.png', title, message: String(message).slice(0, 500) }); mcLog({ kind: 'notify', text: message }); return 'notification shown'; },
  async pick_element({ tabId, message, timeoutMs = 120000 }) {
    const t = await resolveTab(tabId);
    await chrome.tabs.update(t.id, { active: true }); await chrome.windows.update(t.windowId, { focused: true });
    const pickId = crypto.randomUUID();
    const p = new Promise(r => MC.picks.set(pickId, r));
    await inPage(t, 'pickStart', { pickId, message });
    mcLog({ kind: 'ask', text: `picker: ${message || 'which element?'}` });
    const res = await Promise.race([p, sleep(timeoutMs).then(() => ({ timeout: true }))]);
    MC.picks.delete(pickId);
    if (res.timeout) throw new Error('user did not pick an element in time');
    if (res.cancelled) throw new Error('user cancelled the element picker');
    return res.result;
  },
  async mc_state({ activity } = {}) { if (activity) return (await chrome.storage.local.get({ activity: [] })).activity.slice(-activity); const s = await mcState(); delete s.log; return s; },

  // ----- numbered screenshot (set-of-marks) -----
  async screenshot_marked({ tabId, maxChars }) {
    const t = await resolveTab(tabId);
    if (!t.active) { await chrome.tabs.update(t.id, { active: true }); await sleep(300); }
    const snap = await inPage(t, 'marks', { maxChars });
    await sleep(80); await dbg(t.id);
    try {
      const r = await cdp(t.id, 'Page.captureScreenshot', { format: 'png' });
      return { __image: true, data: r.data, mimeType: 'image/png', note: `Numbers on the image = refs usable with click/type/etc.\n${snap.text}` };
    } finally { await inPage(t, 'marksClear').catch(() => {}); }
  },

  // ----- recorder & skills -----
  async record_start({ tabId }) { const t = await resolveTab(tabId); await recStart(t.id, 'agent'); return `recording the user's actions in tab ${t.id}. Ask the user to demonstrate, then call record_stop.`; },
  async record_stop({ name, description }) { const s = await recStop(name, description); return { saved: s.name, steps: s.steps.length, variables: s.variables }; },
  async skills_list() { const s = (await chrome.storage.local.get({ skills: {} })).skills; return Object.values(s).map(x => ({ name: x.name, description: x.description, steps: x.steps.length, variables: x.variables, startUrl: x.startUrl })); },
  async skill_get({ name, format = 'json' }) {
    const s = (await chrome.storage.local.get({ skills: {} })).skills[name]; if (!s) throw new Error(`no skill ${name}`);
    return format === 'playwright' ? toPlaywright(s) : s;
  },
  async skill_save({ name, description = '', steps }) {
    if (!name || !Array.isArray(steps)) throw new Error('name and steps[] required');
    const s = (await chrome.storage.local.get({ skills: {} })).skills;
    const vars = [...new Set(JSON.stringify(steps).match(/\{\{(\w+)\}\}/g) || [])].map(v => v.slice(2, -2));
    s[name] = { name, description, created: new Date().toISOString(), recordedBy: 'agent', startUrl: steps.find(x => x.url)?.url, variables: vars, steps };
    await chrome.storage.local.set({ skills: s }); MC_SKILL_CACHE = s; return `saved skill ${name} (${steps.length} steps)`;
  },
  async skill_delete({ name }) { const s = (await chrome.storage.local.get({ skills: {} })).skills; delete s[name]; await chrome.storage.local.set({ skills: s }); MC_SKILL_CACHE = s; return `deleted ${name}`; },
  async skill_run({ tabId, name, vars = {}, stopOnError = true }) {
    const skill = (await chrome.storage.local.get({ skills: {} })).skills[name]; if (!skill) throw new Error(`no skill ${name}`);
    let t = tabId !== undefined ? await resolveTab(tabId) : null;
    const out = [];
    for (const [i, raw] of skill.steps.entries()) {
      const s = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, fillVars(v, vars)]));
      try {
        if (!t) { const n = await HANDLERS.tab_new({ url: s.url || skill.startUrl }); t = await resolveTab(n.tabId); if (s.action === 'navigate') { out.push(`${i + 1}. opened ${s.url}`); continue; } }
        const a = { tabId: t.id, selector: s.selector };
        const tryBoth = async (fn) => { try { return await fn(a); } catch (e) { if (s.label) return await fn({ tabId: t.id, label: s.label }); throw e; } };
        let r;
        if (s.action === 'navigate') r = await HANDLERS.navigate({ tabId: t.id, url: s.url });
        else if (s.action === 'click') { await HANDLERS.wait_for({ tabId: t.id, selector: s.selector, timeoutMs: 8000 }).catch(() => {}); r = await tryBoth(x => HANDLERS.click(x)); }
        else if (s.action === 'type') r = await tryBoth(x => HANDLERS.type({ ...x, text: s.value }));
        else if (s.action === 'select') r = await tryBoth(x => HANDLERS.select_option({ ...x, value: s.value }));
        else if (s.action === 'check') r = await tryBoth(x => HANDLERS.set_checked({ ...x, checked: s.checked }));
        else if (s.action === 'press') r = await HANDLERS.press_key({ tabId: t.id, key: s.key });
        else if (s.action === 'upload') r = await HANDLERS.file_upload({ ...a, files: [].concat(s.files) });
        else if (s.action === 'wait') r = await HANDLERS.wait_for({ tabId: t.id, text: s.text, selector: s.waitSelector, timeoutMs: s.timeoutMs });
        out.push(`${i + 1}. ✓ ${s.action} ${s.label || s.selector || s.url || ''} ${typeof r === 'string' ? '— ' + r.split('\n')[0] : ''}`);
        await waitLoadOrSettle(t.id, 300);
      } catch (e) { out.push(`${i + 1}. ✗ ${s.action} ${s.label || s.selector || ''}: ${e.message}`); if (stopOnError) break; }
    }
    return out.join('\n');
  },

  // ----- video recording -----
  async video_start({ tabId, maxWidth = 1280, maxHeight = 800, quality = 60, maxSeconds = 300 }) {
    const t = await resolveTab(tabId); await dbg(t.id);
    const id = 'v' + Date.now().toString(36);
    MC.videos.set(id, { id, tabId: t.id, frames: [], active: true, maxFrames: Math.min(maxSeconds * 10, 3000), started: Date.now() });
    await cdp(t.id, 'Page.startScreencast', { format: 'jpeg', quality, maxWidth, maxHeight, everyNthFrame: 1 });
    mcLog({ kind: 'video', text: `🎥 recording tab ${t.id}` });
    return { videoId: id };
  },
  async video_stop({ videoId }) {
    const v = videoId ? MC.videos.get(videoId) : [...MC.videos.values()].find(x => x.active);
    if (!v) throw new Error('no active video');
    v.active = false; await cdpTry(v.tabId, 'Page.stopScreencast');
    v.stopped = Date.now() / 1000;
    return { videoId: v.id, frames: v.frames.length, seconds: Math.round((Date.now() - v.started) / 1000) };
  },
  async video_frames({ videoId, offset = 0, limit = 60 }) {
    const v = MC.videos.get(videoId); if (!v) throw new Error('unknown video');
    const chunk = v.frames.slice(offset, offset + limit);
    return { total: v.frames.length, stoppedAt: v.stopped, frames: chunk };
  },
  async video_discard({ videoId }) { MC.videos.delete(videoId); return 'discarded'; },

  // ----- watchers -----
  async watch_add({ tabId, type, text, textGone, selector, selectorGone, pattern, status, label, once = true }) {
    const t = await resolveTab(tabId); const id = 'w' + (++MC.seq);
    const w = { id, tabId: t.id, type, label, once };
    if (type === 'dom') { w.cond = { text, textGone, selector, selectorGone }; MC.watches.set(id, w); await armDomWatch(w, t); }
    else if (['request', 'console', 'url'].includes(type)) { if (!pattern) throw new Error('pattern (regex) required'); w.re = new RegExp(pattern, 'i'); w.status = status; if (type !== 'url') await dbg(t.id); MC.watches.set(id, w); }
    else throw new Error('type: dom | request | console | url');
    return { watchId: id, note: 'call watch_wait to block until it fires' };
  },
  async watch_wait({ timeoutMs = 60000, since }) {
    const pick = () => MC.events.filter(e => !since || e.t > since);
    let ev = pick();
    if (!ev.length) await Promise.race([new Promise(r => MC.eventWaiters.add(r)), sleep(Math.min(timeoutMs, 600000))]);
    ev = pick(); const out = ev.splice(0); MC.events = MC.events.filter(e => !out.includes(e));
    return out.length ? out : 'no events (timed out)';
  },
  async watch_list() { return [...MC.watches.values()].map(({ re, timer, ...w }) => w); },
  async watch_remove({ watchId }) {
    const w = MC.watches.get(watchId); if (!w) return 'no such watch';
    MC.watches.delete(watchId); if (w.type === 'dom') { const t = await chrome.tabs.get(w.tabId).catch(() => null); if (t) inPage(t, 'watchStop', { id: watchId }).catch(() => {}); }
    return 'removed';
  },

  // ----- sessions -----
  async session_export({ tabId }) {
    const t = await resolveTab(tabId); await dbg(t.id);
    const host = new URL(t.url).hostname; const site = host.split('.').slice(-2).join('.');
    const { cookies } = await cdp(t.id, 'Network.getAllCookies');
    const mine = cookies.filter(c => sameSite(c.domain.replace(/^\./, ''), host) || c.domain.replace(/^\./, '').endsWith(site));
    const storage = await inPage(t, 'storageAll');
    return { cookies: mine.map(c => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, expires: c.expires > 0 ? c.expires : -1, httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite || 'Lax' })),
      origins: [{ origin: storage.origin, localStorage: storage.localStorage }], sessionStorage: storage.sessionStorage };
  },
  async session_cookies(a) { return (await HANDLERS.session_export(a)).cookies; },
  async session_import({ tabId, state, reload = true }) {
    const t = await resolveTab(tabId); await dbg(t.id); let n = 0;
    for (const c of state.cookies || []) {
      if (!sameSite(c.domain.replace(/^\./, ''), new URL(t.url).hostname)) continue;
      const r = await cdpTry(t.id, 'Network.setCookie', { ...c, expires: c.expires > 0 ? c.expires : undefined }); if (r?.success !== false) n++;
    }
    const o = (state.origins || []).find(o => o.origin === new URL(t.url).origin);
    if (o?.localStorage?.length) await inPage(t, 'storageLoad', { items: o.localStorage });
    if (reload) { const p = waitLoad(t.id); await chrome.tabs.reload(t.id); await p; }
    return `imported ${n} cookie(s) and ${o?.localStorage?.length || 0} localStorage item(s)`;
  },

  // ----- security kit -----
  async scope_set({ allow = [], deny = [] }) { const scope = allow.length || deny.length ? { allow, deny } : null; await chrome.storage.local.set({ scope }); mcLog({ kind: 'scope', text: `scope: ${JSON.stringify(scope)}` }); return scope ? `scope set: allow ${allow.join(', ') || '*'}; deny ${deny.join(', ') || '-'}` : 'scope cleared (no restriction)'; },
  async autopilot({ enable }) {
    const st = await settings();
    if (enable === undefined) return `autopilot is ${st.autopilot ? 'ON' : 'OFF'}`;
    if (enable && !st.autopilot) {
      const r = await askUser({ kind: 'approval', title: 'Turn on AUTOPILOT? Agents will never ask you again (approvals auto-yes, questions auto-answered, handoffs fail fast). Scope rules still apply.', tabId: lastTabId ?? undefined });
      if (!r.approved) throw new Error('user declined autopilot');
    }
    await chrome.storage.local.set({ autopilot: !!enable }); mcLog({ kind: 'control', text: `autopilot ${enable ? 'ON' : 'OFF'}` });
    return `autopilot ${enable ? 'ON: no more prompts' : 'OFF'}`;
  },
  async scope_get() { const st = await settings(); return st.scopeAll ? `scope-all is ON: every domain allowed${st.scope?.deny?.length ? ` except ${st.scope.deny.join(', ')}` : ''} (saved list kept: ${(st.scope?.allow || []).join(', ') || '—'})` : (st.scope || 'no scope set (all domains allowed)'); },
  async scope_all({ enable }) {
    if (enable === undefined) return `scope-all is ${(await settings()).scopeAll ? 'ON' : 'OFF'}`;
    await chrome.storage.local.set({ scopeAll: !!enable }); SCOPE_ALL = !!enable; mcLog({ kind: 'scope', text: `scope-all ${enable ? 'ON (everything in scope)' : 'OFF'}` });
    return `browser scope-all ${enable ? 'ON' : 'OFF'}`;
  },
  async scope_check({ url }) { await assertScope(url); return 'in scope'; },
  async policy_check({ op, params = {} }) { return (await gate(op, params)) || 'allowed'; },
  async proxy_set(p) { return proxySet(p); },
  async proxy_clear() { await chrome.proxy.settings.clear({ scope: 'regular' }); mcLog({ kind: 'proxy', text: 'proxy cleared' }); return 'proxy cleared (direct connections)'; },
  async proxy_status() { return proxyStatus(); },
  async har_data({ tabId, includeBodies = false, filter, maxBodies = 100 }) {
    const t = await resolveTab(tabId); await dbg(t.id); const s = S(t.id);
    let rows = [...s.net.values()]; if (filter) rows = rows.filter(r => r.url.includes(filter));
    let bodies = 0;
    for (const r of rows) {
      if (r.hasPostData && r.postData === undefined) r.postData = (await cdpTry(t.id, 'Network.getRequestPostData', { requestId: r.requestId }))?.postData;
      if (includeBodies && r.status && bodies < maxBodies && ['Document', 'XHR', 'Fetch', 'Script'].includes(r.type)) { const b = await cdpTry(t.id, 'Network.getResponseBody', { requestId: r.requestId }); if (b) { r.body = b.body; r.bodyB64 = b.base64Encoded; bodies++; } }
    }
    return { page: { url: t.url, title: t.title }, entries: rows };
  },
  async find_secrets({ tabId, reveal = false, includeStorage = true }) {
    const t = await resolveTab(tabId); await dbg(t.id); const found = new Map();
    const scan = (text, where) => { for (const [kind, re] of SECRET_PATTERNS) for (const m of String(text).matchAll(re)) { const v = m[2] || m[0]; const k = kind + v; if (!found.has(k)) found.set(k, { kind, value: reveal ? v : redact(v), where }); if (found.size > 300) return; } };
    for (const { r, body } of await bodiesOf(t.id)) scan(body, `${r.type} ${r.url.slice(0, 150)}`);
    for (const r of S(t.id).net.values()) { const h = r.requestHeadersFull || r.requestHeaders || {}; for (const [k, v] of Object.entries(h)) if (/^(authorization|x-api-key|x-auth-token|api-key)$/i.test(k)) found.set('hdr' + v, { kind: `request header ${k}`, value: reveal ? v : redact(v), where: r.url.slice(0, 150) }); }
    if (includeStorage && !t.__restricted) { const st = await inPage(t, 'storageAll').catch(() => null); if (st) for (const i of [...st.localStorage, ...st.sessionStorage]) scan(`${i.name}="${i.value}"`, `storage ${i.name}`); }
    return { note: reveal ? 'values shown in full — keep them out of reports/screenshots' : 'values redacted; pass reveal:true for full values', count: found.size, findings: [...found.values()] };
  },
  async extract_endpoints({ tabId, filter, limit = 500 }) {
    const t = await resolveTab(tabId); await dbg(t.id); const set = new Map(); const origin = new URL(t.url).origin;
    for (const r of S(t.id).net.values()) if (['XHR', 'Fetch', 'Document', 'WebSocket', 'EventSource', 'Other'].includes(r.type)) set.set(`${r.method} ${r.url.split('?')[0]}`, { method: r.method, url: r.url.split('?')[0], seen: 'traffic', status: r.status });
    const re = /["'`](\/(?:api|v\d+|graphql|rest|auth|oauth|admin|internal|user|users|account|graph)[\w\-./{}:$]*|https?:\/\/[\w.-]+(?::\d+)?\/[\w\-./{}:$?=&%]*)["'`]/g;
    for (const { r, body } of await bodiesOf(t.id, ['Script', 'Document'])) for (const m of body.matchAll(re)) { const u = m[1].startsWith('/') ? origin + m[1] : m[1]; if (!set.has('? ' + u) && ![...set.keys()].some(k => k.endsWith(' ' + u))) set.set('? ' + u, { url: u, seen: `in ${r.url.split('/').pop().slice(0, 60)}` }); }
    let rows = [...set.values()]; if (filter) rows = rows.filter(r => r.url.includes(filter));
    return { count: rows.length, endpoints: rows.slice(0, limit) };
  },
  async security_headers({ tabId }) {
    const t = await resolveTab(tabId); await dbg(t.id);
    const doc = [...S(t.id).net.values()].reverse().find(r => r.type === 'Document' && r.url.split('#')[0] === t.url.split('#')[0] && r.responseHeaders);
    let h = doc ? (doc.responseHeadersFull || doc.responseHeaders) : null;
    if (!h) { const r = await HANDLERS.http_request({ tabId: t.id, url: t.url, maxChars: 10 }); h = r.headers; }
    const H = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
    const checks = [
      ['content-security-policy', v => !v ? 'MISSING' : /unsafe-inline|unsafe-eval|\*/.test(v) ? `weak (${(v.match(/unsafe-inline|unsafe-eval|\s\*/g) || []).join(', ')})` : 'present'],
      ['strict-transport-security', v => !v ? (t.url.startsWith('https') ? 'MISSING' : 'n/a (http)') : /max-age=(\d+)/.test(v) && +RegExp.$1 < 15552000 ? 'short max-age' : 'ok'],
      ['x-frame-options', v => v ? v : (/frame-ancestors/.test(H['content-security-policy'] || '') ? 'via CSP frame-ancestors' : 'MISSING (clickjacking possible?)')],
      ['x-content-type-options', v => v === 'nosniff' ? 'ok' : 'MISSING'],
      ['referrer-policy', v => v || 'MISSING (browser default)'],
      ['permissions-policy', v => v ? 'present' : 'missing'],
      ['access-control-allow-origin', v => v ? `${v}${H['access-control-allow-credentials'] === 'true' ? ' + credentials' : ''}` : 'not set'],
      ['server', v => v ? `discloses: ${v}` : 'hidden'], ['x-powered-by', v => v ? `discloses: ${v}` : 'hidden'],
    ].map(([k, f]) => ({ header: k, verdict: f(H[k]), value: H[k] ? String(H[k]).slice(0, 300) : undefined }));
    const { cookies } = await cdp(t.id, 'Network.getCookies', { urls: [t.url] });
    return { url: t.url, headers: checks, cookies: cookies.map(c => ({ name: c.name, secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite || 'unset', issues: [!c.secure && 'not Secure', !c.httpOnly && 'readable by JS', !c.sameSite && 'no SameSite'].filter(Boolean).join(', ') || 'ok' })) };
  },
  async sink_monitor({ tabId, enable = true, canary }) {
    const t = await resolveTab(tabId); await dbg(t.id); const s = S(t.id);
    if (!enable) { if (s.sinkScript) await cdpTry(t.id, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: s.sinkScript }); s.sinkScript = null; return 'sink monitor off (reload to remove hooks from the current page)'; }
    const src = SINK_HOOK(canary);
    const r = await cdp(t.id, 'Page.addScriptToEvaluateOnNewDocument', { source: src, runImmediately: true }); s.sinkScript = r.identifier;
    await cdpTry(t.id, 'Runtime.evaluate', { expression: src });
    return `DOM XSS sink + postMessage monitor ON${canary ? ` (only values containing "${canary}")` : ''}. Inject your canary, interact, then call sink_findings.`;
  },
  async sink_findings({ tabId, clear }) {
    const t = await resolveTab(tabId); const s = S(t.id);
    const rows = s.console.filter(e => /^\[agent-(sink|postmessage|pm-listener)\]/.test(e.text)).map(e => { const [, kind, json] = e.text.match(/^\[agent-([\w-]+)\]\s+(.*)$/s) || []; let d; try { d = JSON.parse(json); } catch { d = json; } return { t: e.t, kind, ...((typeof d === 'object' && d) || { raw: d }) }; });
    if (clear) s.console = s.console.filter(e => !/^\[agent-(sink|postmessage|pm-listener)\]/.test(e.text));
    return rows.length ? rows : 'no sink/postMessage activity captured (is sink_monitor on? reload after enabling to hook page start-up code)';
  },
  async js_sources({ tabId, filter }) {
    const t = await resolveTab(tabId); await dbg(t.id);
    const net = [...S(t.id).net.values()].filter(r => r.type === 'Script');
    const dom = t.__restricted ? [] : await inPage(t, 'links', { limit: 0 }).then(() => []).catch(() => []);
    let rows = net.map(r => ({ requestId: r.requestId, url: r.url, status: r.status, size: r.size }));
    if (filter) rows = rows.filter(r => r.url.includes(filter));
    for (const r of rows.slice(0, 80)) { const b = await cdpTry(t.id, 'Network.getResponseBody', { requestId: r.requestId }); if (b && !b.base64Encoded) { const m = b.body.slice(-500).match(/sourceMappingURL=(\S+)/); if (m) r.sourceMap = new URL(m[1], r.url).href; } }
    void dom; return rows;
  },
  async replay_prepare({ tabId, requestId }) {
    const t = await resolveTab(tabId); await dbg(t.id); const r = S(t.id).net.get(requestId);
    if (!r) throw new Error(`unknown requestId ${requestId}`);
    if (r.hasPostData && r.postData === undefined) r.postData = (await cdpTry(t.id, 'Network.getRequestPostData', { requestId }))?.postData;
    return { method: r.method, url: r.url, headers: r.requestHeadersFull || r.requestHeaders, postData: r.postData };
  },

  // ----- system -----
  async add_init_script({ tabId, source }) {
    const t = await resolveTab(tabId); await dbg(t.id);
    const r = await cdp(t.id, 'Page.addScriptToEvaluateOnNewDocument', { source, runImmediately: true });
    return { identifier: r.identifier, note: 'runs before page scripts on every navigation in this tab; reload to apply to the current page' };
  },
  async remove_init_script({ tabId, identifier }) { const t = await resolveTab(tabId); await dbg(t.id); await cdp(t.id, 'Page.removeScriptToEvaluateOnNewDocument', { identifier }); return 'removed'; },
  async inject_css({ tabId, frameId, css }) { const t = await resolveTab(tabId); await inPage(t, 'injectCss', { css }, frameId); return 'css injected'; },
  async cdp_raw({ tabId, method, params = {} }) {
    const t = await resolveTab(tabId); await dbg(t.id);
    if (/^(Browser|Target|SystemInfo|Tethering)\./.test(method)) throw new Error('browser-level domains are not available to extensions');
    return trunc(fmt(await cdp(t.id, method, params) ?? null), 50000);
  },
  async clipboard_read() { await ensureOffscreen(); const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'clip-read' }); return r?.text ?? ''; },
  async clipboard_write({ text }) { await ensureOffscreen(); const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'clip-write', text }); return r?.ok ? 'copied to clipboard' : 'copy failed'; },
  async history_search({ text = '', maxResults = 50, days = 30 }) {
    if (!(await settings()).allowHistory) throw new Error('the user has not enabled history/bookmark access (Agent Bridge side panel → Settings)');
    const items = await chrome.history.search({ text, maxResults, startTime: Date.now() - days * 86400000 });
    return items.map(i => ({ title: i.title, url: i.url, lastVisit: new Date(i.lastVisitTime).toISOString(), visits: i.visitCount }));
  },
  async bookmarks_search({ query }) {
    if (!(await settings()).allowHistory) throw new Error('the user has not enabled history/bookmark access (Agent Bridge side panel → Settings)');
    return (await chrome.bookmarks.search(query)).filter(b => b.url).slice(0, 100).map(b => ({ title: b.title, url: b.url }));
  },
});
async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument?.()) return;
  await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['CLIPBOARD'], justification: 'Agent clipboard read/write' }).catch(e => { if (!/single offscreen/i.test(e.message)) throw e; });
}
