// Agent Bridge for Firefox / Tor Browser (MV2).
// Transport: native messaging to native-relay.mjs, which talks to the hub on 127.0.0.1 and holds the token.
// Firefox has no chrome.debugger, so input is synthesized in the page (page.js) instead of trusted CDP input.
'use strict';
const VERSION = browser.runtime.getManifest().version;
const RELAY = 'com.agentbridge.relay';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const DEFAULTS = { autopilot: false, label: '', allowAllTabs: false, approvalMode: 'risky', browserId: '' };
const cfg = () => browser.storage.local.get(DEFAULTS);

// ------------------------------------------------------------------ connection
let port = null, connected = false, lastError = 'starting', host = 'Firefox', backoff = 1000;
function badge(text, color = '#7c3aed') { browser.browserAction.setBadgeText({ text }); browser.browserAction.setBadgeBackgroundColor({ color }); }
function refreshBadge() {
  if (MC.stopped) badge('STOP', '#b91c1c'); else if (MC.pending.size) badge('?', '#d97706');
  else if (connected) badge('ON', '#16a34a'); else badge('OFF', '#6b7280');
}
function connect() {
  try { port = browser.runtime.connectNative(RELAY); } catch (e) { lastError = String(e.message || e); return retry(); }
  port.onMessage.addListener(onRelay);
  port.onDisconnect.addListener((p) => {
    connected = false; port = null;
    lastError = p.error?.message || 'relay stopped';
    if (/No such native application|not found/i.test(lastError)) lastError = 'relay not found: run ./install.sh in ~/tools/agent-bridge, then wait up to 30 s (it retries by itself)';
    refreshBadge(); retry();
  });
}
function retry() { setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 30000); }
const send = (m) => { try { port?.postMessage(m); } catch { /* port gone */ } };

async function onRelay(m) {
  if (m.type === 'relay-open') {
    host = m.host || host; backoff = 1000;
    const c = await cfg();
    let id = c.browserId; if (!id) { id = Math.random().toString(16).slice(2, 10); await browser.storage.local.set({ browserId: id }); }
    const bi = await browser.runtime.getBrowserInfo();
    send({ type: 'hello', browser: { id, name: host, label: c.label, version: bi.version, extVersion: VERSION, engine: 'firefox' } });
    return;
  }
  if (m.type === 'relay-closed') { connected = false; lastError = m.code === 4001 ? 'hub rejected the token' : 'hub not reachable (agent-bridge.socket off?)'; refreshBadge(); return; }
  if (m.type === 'welcome') { connected = true; lastError = ''; refreshBadge(); return; }
  if (m.type === 'ping') { send({ type: 'pong' }); return; }
  if (m.id === undefined || !m.op) return;
  const params = m.params || {};
  try {
    const h = HANDLERS[m.op];
    if (!h) throw new Error(`"${m.op}" is not available in ${host}: it needs the Chrome DevTools protocol (or this add-on version is older than the MCP server). Keep working in this browser with the other tools (snapshot, click, type, fill_form, get_text, screenshot, evaluate…).`);
    const note = await gate(m.op, params);
    let result = GUARDED.has(m.op) ? await resolveTab(params.tabId).then(t => guarded(t.id, params.frameId, () => h({ ...params, tabId: t.id }))) : await h(params);
    if (note) result = typeof result === 'string' ? result + note : result;
    if (!QUIET.has(m.op)) mcLog(`${m.op} ${JSON.stringify(params).slice(0, 120)}`, true, { kind: 'tool', op: m.op, ok: true });
    send({ id: m.id, result });
  } catch (e) {
    if (!QUIET.has(m.op)) mcLog(`${m.op} ✗ ${String(e?.message || e).slice(0, 160)}`, false, { kind: 'tool', op: m.op, ok: false });
    send({ id: m.id, error: String(e?.message || e) });
  }
}
const GUARDED = new Set(['click', 'hover', 'type', 'press_key', 'select_option', 'set_checked', 'fill_form', 'evaluate', 'navigate', 'history']);
const QUIET = new Set(['profile_info', 'wait', 'mc_state']);

// ------------------------------------------------------------------ which tabs agents may touch
const agentTabs = new Set();            // opened by agents or shared by the user from the popup
browser.tabs.onRemoved.addListener((id) => { agentTabs.delete(id); if (lastTabId === id) lastTabId = null; });
let lastTabId = null;
async function allowed(tab) { return agentTabs.has(tab.id) || (await cfg()).allowAllTabs; }
async function visibleTabs() { const all = await browser.tabs.query({}); const c = await cfg(); return all.filter(t => c.allowAllTabs || agentTabs.has(t.id)); }
async function resolveTab(tabId) {
  if (tabId !== undefined && tabId !== null) {
    const t = await browser.tabs.get(tabId).catch(() => null);
    if (!t) throw new Error(`no tab ${tabId}`);
    if (!(await allowed(t))) throw new Error(`tab ${tabId} is not shared with agents (the user can share it from the Agent Bridge button)`);
    lastTabId = t.id; return t;
  }
  if (lastTabId !== null) { const t = await browser.tabs.get(lastTabId).catch(() => null); if (t) return t; }
  const ts = await visibleTabs();
  if (!ts.length) throw new Error('no agent tabs yet: use tab_new');
  const t = ts.find(x => x.active) || ts[ts.length - 1]; lastTabId = t.id; return t;
}
const tabInfo = (t) => ({ tabId: t.id, title: t.title, url: t.url, active: t.active, windowId: t.windowId, status: t.status, private: t.incognito });
function waitLoad(tabId, timeoutMs = 30000) {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(to); clearInterval(iv); browser.tabs.onUpdated.removeListener(l); resolve(); };
    const l = (id, ch) => { if (id === tabId && ch.status === 'complete') done(); };
    const to = setTimeout(done, timeoutMs);
    const iv = setInterval(() => loadDialog(tabId).then(y => { if (y) done(); }), 1000);   // frozen by a dialog: it will not finish
    browser.tabs.onUpdated.addListener(l);
    browser.tabs.get(tabId).then(t => { if (t.status === 'complete' && !/^about:blank$/.test(t.url)) { /* may already be done */ } }).catch(done);
  });
}

// ------------------------------------------------------------------ page engine (shared page.js)
const PRIV = /^(about:|moz-extension:|view-source:|resource:|chrome:)/;
const STUCK = Symbol('stuck');
const LOAD_DIALOG = 'the page opened a JavaScript dialog while loading and is frozen until the user answers it (add-ons cannot press its buttons in this browser). Ask the user to answer it, or close the tab.';
async function timersStopped(tabId, where) {
  const ask = (code) => Promise.race([browser.tabs.executeScript(tabId, { code, ...where, runAt: 'document_start' }).then(r => r?.[0] === true, () => null), sleep(4000).then(() => false)]);
  return (await ask('new Promise(r => setTimeout(() => r(true), 0))')) === false && (await ask('true')) === true;
}
// Between tasks document.currentScript is always null: seeing one means that script is frozen inside a dialog.
async function loadDialog(tabId) {
  const [b] = await Promise.race([browser.tabs.executeScript(tabId, { code: '!!document.currentScript', runAt: 'document_start' }).catch(() => []), sleep(1000).then(() => [])]);
  return b === true;
}
const USER_ONLY = 'Add-ons cannot press its buttons in this browser: ask the user to answer it, or close the tab. To have dialogs answered for you, set dialog_policy accept or dismiss before the action.';
async function inPage(tab, op, args = {}, frameId) {
  if (PRIV.test(tab.url || '')) throw new Error(`cannot script browser page ${tab.url}; navigate somewhere first`);
  const where = frameId ? { frameId } : {};
  const ready = browser.tabs.executeScript(tab.id, { file: '/page.js', ...where, runAt: 'document_idle' }); ready.catch(() => {});
  for (let i = 0; await Promise.race([ready.then(() => 0), sleep(i ? 1000 : 300).then(() => STUCK)]) === STUCK; i++) {
    if (await loadDialog(tab.id)) throw new Error(LOAD_DIALOG);
    if (i >= 25) throw new Error('the page is still loading after 25s; try again, or navigate somewhere else');
  }
  // __agentBusy is set only while our own synchronous page code runs. Firefox still runs other scripts while a dialog
  // is open, so a second script that finds it set knows the first one is frozen inside alert/confirm/prompt.
  const code = `(async () => { let r; globalThis.__agentBusy = true; try { r = globalThis.__agentOp(${JSON.stringify(op)}, ${JSON.stringify(args)}); } finally { globalThis.__agentBusy = false; } return r && typeof r.then === 'function' ? await r : r; })()`;
  const run = browser.tabs.executeScript(tab.id, { code, ...where, runAt: 'document_idle' }); run.catch(() => {});
  let over = false;
  const frozen = (async () => {
    while (!over) {
      await sleep(600); if (over) return;
      const [b] = await browser.tabs.executeScript(tab.id, { code: 'globalThis.__agentBusy === true', ...where, runAt: 'document_start' }).catch(() => []);
      if (b && !over) return STUCK;
      // A dialog opened later by async code: Firefox stops the page's timers while it is open, but still runs our scripts.
      if (b === false && !over && await timersStopped(tab.id, where) && !over) return STUCK;
    }
  })();
  let got; try { got = await Promise.race([run, frozen]); } finally { over = true; }
  if (got === STUCK) throw Object.assign(new Error(`a JavaScript dialog opened and is waiting. ${USER_ONLY}`), { dialogOpen: true });
  const [res] = got || [];
  if (!res) throw new Error('page did not answer (navigating, or frame gone?)');
  if (res.__error) throw new Error(res.__error);
  return res.__ok;
}
const tgt = (a) => ({ ref: a.ref, selector: a.selector, text: a.label });
const hasTarget = (a) => a.ref !== undefined || !!a.selector || !!a.label;
const trunc = (s, n) => (s.length > n ? s.slice(0, n) + `\n…(truncated, ${s.length} chars)` : s);
async function settle(tabId, ms = 400) { await sleep(ms); const t = await browser.tabs.get(tabId).catch(() => null); if (t?.status === 'loading') await waitLoad(tabId, 15000); }

// dialog policy survives navigations
const dialogPolicy = new Map();   // tabId -> { mode, promptText } | { manual: true }
const arming = new Map();         // tabId -> number of actions running now
const polFor = (id) => dialogPolicy.get(id) || (arming.has(id) ? { mode: 'dismiss' } : null);
browser.webNavigation.onCommitted.addListener(async (d) => {
  const pol = polFor(d.tabId); if (!pol || pol.manual || d.frameId !== 0) return;
  await browser.tabs.executeScript(d.tabId, { file: '/page.js', runAt: 'document_start' }).catch(() => {});
  await browser.tabs.executeScript(d.tabId, { code: `globalThis.__agentOp('dialogs', ${JSON.stringify(pol)})`, runAt: 'document_start' }).catch(() => {});
});

const dialogText = (l, policy) => l.map(d => `\n⚠ The page opened ${d.type}("${d.message.slice(0, 200)}"); it was answered ${d.answered}${policy ? ' (by the dialog policy)' : d.type === 'alert' ? '' : '. If OK is what you want, set dialog_policy mode=accept for this tab and repeat the action.'}`).join('');
// Run an action that may open a dialog. Without a policy, dialogs are answered Cancel while the action runs and named in
// its result; afterwards the page gets its own dialogs back, for the user. With policy manual the real dialog stays open.
async function guarded(tabId, frameId, fn) {
  const own = dialogPolicy.get(tabId); const live = () => browser.tabs.get(tabId);
  const temp = !own; if (temp) arming.set(tabId, (arming.get(tabId) || 0) + 1);
  try {
    await inPage(await live(), 'dialogs', own || { mode: 'dismiss' }, frameId).catch(() => {});   // a policy too: this frame, or the last page load, may have missed it
    let r;
    try { r = await fn(); } catch (e) { if (!e.dialogOpen) throw e; return `done, but a JavaScript dialog opened: ${e.message} Do not repeat the action.`; }
    if (await loadDialog(tabId)) return (typeof r === 'string' ? r : JSON.stringify(r, null, 1)) + `\n⚠ JavaScript dialog opened: ${LOAD_DIALOG}`;
    if (own?.manual) return r;
    const l = await inPage(await live(), 'dialogLog', { fresh: true }, frameId).catch(() => []);
    return l.length ? (typeof r === 'string' ? r : JSON.stringify(r, null, 1)) + dialogText(l, !!own) : r;
  } finally {
    if (temp) {
      const n = arming.get(tabId) - 1; if (n > 0) arming.set(tabId, n); else arming.delete(tabId);
      if (n <= 0 && !dialogPolicy.has(tabId)) for (const f of new Set([undefined, frameId || undefined])) await live().then(t => inPage(t, 'dialogs', { manual: true }, f)).catch(() => {});
    }
  }
}
browser.tabs.onRemoved.addListener((id) => { dialogPolicy.delete(id); arming.delete(id); });

// ------------------------------------------------------------------ mission control: STOP, approvals, log
const MC = { stopped: false, pending: new Map(), seq: 0, log: [], picks: new Map() };
// Kept across restarts (last 500), except in Tor Browser: time, kind, tool, ok. Never arguments, page text or anything typed.
let saved = null, saveTimer = null;
function keepLog(row) {
  if (host === 'Tor Browser') return;   // it promises to leave no trace on disk
  saved ??= browser.storage.local.get({ activity: [] }).then(v => v.activity);
  saved.then(l => { l.push({ t: new Date().toISOString(), ...row }); if (l.length > 500) l.splice(0, l.length - 500); saveTimer ??= setTimeout(() => { saveTimer = null; browser.storage.local.set({ activity: l }); }, 1000); }).catch(() => {});
}
function mcLog(text, ok = true, row = null) { if (row) keepLog(row); MC.log.push({ t: new Date().toLocaleTimeString(), text, ok }); if (MC.log.length > 200) MC.log.shift(); }
const RISKY_RE = /\b(submit|pay|payment|buy|purchase|order|checkout|check out|send|delete|remove|destroy|confirm|transfer|withdraw|deposit|post|publish|share|sign ?up|register|subscribe|unsubscribe|deactivate|apply|accept|agree|authori[sz]e|allow|grant|install|donate|reserve|invite|revoke|reset)\b/i;
const INPUT_OPS = new Set(['click', 'hover', 'type', 'press_key', 'select_option', 'set_checked', 'fill_form', 'navigate', 'history', 'tab_new', 'tab_close', 'evaluate', 'http_request', 'storage', 'pick_element']);
async function gate(op, p) {
  if (MC.stopped && !['profile_info', 'tabs_list'].includes(op)) throw new Error('⛔ The user pressed STOP in Agent Bridge. Do not retry: tell the user you stopped and wait until they press Resume.');
  if (MC.pending.size && INPUT_OPS.has(op)) throw new Error('⏳ Waiting for the user to answer a prompt in the browser. Do not act until they respond.');
  const c = await cfg(); const mode = c.autopilot ? 'off' : c.approvalMode;
  let reason = null;
  if (mode === 'all' && INPUT_OPS.has(op) && op !== 'pick_element') reason = `${op} ${JSON.stringify(p).slice(0, 160)}`;
  else if (mode === 'risky') {
    try {
      if (op === 'click' || op === 'set_checked') {
        const t = await resolveTab(p.tabId); const i = await inPage(t, 'riskInfo', tgt(p), p.frameId);
        if (RISKY_RE.test(i.label) || (i.isSubmit && (i.payment || i.formButtons.some(b => RISKY_RE.test(b))))) reason = `click "${i.label || i.tag}"${i.payment ? ' (payment form!)' : ''}`;
      } else if ((op === 'press_key' && /(^|\+)Enter$/.test(p.key || '')) || (op === 'type' && p.submit)) {
        const t = await resolveTab(p.tabId); const i = await inPage(t, 'riskInfo', op === 'type' ? tgt(p) : {}, p.frameId).catch(() => null);
        if (i && i.inForm && (i.payment || i.formButtons.some(b => RISKY_RE.test(b)))) reason = `submit a form (${i.formButtons.slice(0, 3).join(' / ')})`;
      } else if (op === 'fill_form' && p.submit) reason = `fill ${p.fields?.length || 0} field(s) and submit`;
      else if (op === 'http_request' && !/^(GET|HEAD|OPTIONS)$/i.test(p.method || 'GET')) reason = `send ${String(p.method).toUpperCase()} request to ${p.url}`;
    } catch { /* not resolvable: let the handler report it */ }
  }
  if (!reason) return '';
  const tab = await resolveTab(p.tabId).catch(() => null);
  const r = await askUser({ kind: 'approval', title: reason, detail: `Tool: ${op}`, tabId: tab?.id });
  if (!r.approved) throw new Error(`✋ The user DENIED: ${reason}${r.note ? ` — user says: “${r.note}”` : ''}. Do not retry; ask the user how to proceed.`);
  return `\n(✅ approved by user${r.note ? `: “${r.note}”` : ''})`;
}
function overlayCode(id, kind, title, detail, choices) {
  // Runs in the content-script world; buttons only react to real (isTrusted) clicks.
  return `(() => { const id=${JSON.stringify(String(id))}; if (document.getElementById('__agent_mc_'+id)) return;
    const host=document.createElement('div'); host.id='__agent_mc_'+id; host.style.cssText='all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647';
    const root=host.attachShadow({mode:'closed'}); const color=${JSON.stringify(kind === 'handoff' ? '#2563eb' : kind === 'question' ? '#059669' : '#d97706')};
    const box=document.createElement('div'); box.style.cssText='font:14px sans-serif;width:330px;background:#fff;color:#111;border:3px solid '+color+';border-radius:10px;box-shadow:0 8px 30px #0006;padding:12px';
    const h=document.createElement('div'); h.style.cssText='font-weight:700;color:'+color; h.textContent=${JSON.stringify(kind === 'handoff' ? '🙋 Your turn: the agent is waiting' : kind === 'question' ? '💬 The agent asks' : '🤖 Agent wants to…')};
    const t=document.createElement('div'); t.style.cssText='font-weight:600;margin:6px 0'; t.textContent=${JSON.stringify(title)};
    const d=document.createElement('div'); d.style.cssText='font-size:12px;white-space:pre-wrap;max-height:120px;overflow:auto'; d.textContent=${JSON.stringify(detail || '')};
    const note=document.createElement('textarea'); note.placeholder='Optional note to the agent'; note.style.cssText='width:100%;box-sizing:border-box;height:40px;margin-top:6px';
    const row=document.createElement('div'); row.style.cssText='display:flex;gap:8px;margin-top:8px';
    for (const [v,txt,yes] of ${JSON.stringify(choices)}) { const b=document.createElement('button'); b.textContent=txt; b.style.cssText='flex:1;padding:8px;border-radius:6px;border:1px solid #888;font-weight:600;cursor:pointer;'+(yes?'background:'+color+';color:#fff;border-color:'+color:'');
      b.addEventListener('click', (e) => { if (!e.isTrusted) return; browser.runtime.sendMessage({ type:'mc-answer', id:Number(id), value:v, note:note.value }); host.remove(); }, true); row.appendChild(b); }
    box.append(h,t,d,note,row); root.appendChild(box); document.documentElement.appendChild(host); })()`;
}
async function askUser({ kind = 'approval', title, detail = '', tabId, choices, timeoutMs }) {
  const _c = await cfg(); if (_c.autopilot || (_c.approvalMode === 'off' && kind !== 'handoff')) {   // a handoff is not an approval
      // autopilot or 'Ask me before: nothing': answer instantly, never block the agent
    mcLog(`🤖 autopilot ${kind}: ${title}`);
    if (kind === 'handoff') return { approved: false, value: 'autopilot', note: 'autopilot is ON: no human available' };
    return { approved: true, value: kind === 'question' ? (choices?.[0]?.[0] || 'yes') : 'approve', note: 'auto-answered (autopilot)' };
  }
  const id = ++MC.seq;
  choices = choices || (kind === 'handoff' ? [['done', 'Done: continue', true], ['deny', 'Stop task']] : kind === 'question' ? [['yes', 'Yes', true], ['no', 'No']] : [['approve', 'Approve', true], ['deny', 'Deny']]);
  timeoutMs = timeoutMs || (kind === 'handoff' ? 15 * 60000 : 180000);
  let resolve; const p = new Promise(r => { resolve = r; });
  MC.pending.set(id, { id, kind, title, detail, tabId, choices, resolve });
  refreshBadge(); mcLog(`asks: ${title}`, true, { kind: 'ask' });
  if (tabId) browser.tabs.executeScript(tabId, { code: overlayCode(id, kind, title, detail, choices) }).catch(() => {});
  browser.notifications.create('mc-' + id, { type: 'basic', iconUrl: 'icons/icon128.png', title: kind === 'handoff' ? 'Agent needs you' : 'Agent Bridge: approval needed', message: String(title).slice(0, 200) }).catch(() => {});
  const timer = setTimeout(() => answer(id, kind === 'handoff' ? 'timeout' : 'deny', 'no answer (timed out)'), timeoutMs);
  const r = await p; clearTimeout(timer); return r;
}
function answer(id, value, note = '') {
  const q = MC.pending.get(id); if (!q) return false;
  MC.pending.delete(id);
  if (q.tabId) browser.tabs.executeScript(q.tabId, { code: `document.getElementById('__agent_mc_${id}')?.remove()` }).catch(() => {});
  browser.notifications.clear('mc-' + id).catch(() => {});
  mcLog(`${q.title} → ${value}${note ? ` (“${note}”)` : ''}`, true, { kind: 'answer' });
  q.resolve({ approved: ['approve', 'done', 'yes'].includes(value), value, note }); refreshBadge(); return true;
}

// ----- Burp proxy, switched by the user from the popup. Never in Tor Browser: it would bypass Tor. -----
let burp = null;
browser.storage.local.get({ burp: null }).then(r => { burp = r.burp; applyBurp(); });
const viaBurp = (d) => {
  const h = new URL(d.url).hostname;
  return h === 'localhost' || h === '127.0.0.1' ? { type: 'direct' } : { type: 'http', host: burp.host, port: burp.port };
};
function applyBurp() {   // listen only while on, so the browser's own proxy settings stay in charge otherwise
  browser.proxy.onRequest.removeListener(viaBurp);
  if (burp && host !== 'Tor Browser') browser.proxy.onRequest.addListener(viaBurp, { urls: ['<all_urls>'] });
}

// messages from overlays, picker and the popup (only from this extension)
browser.runtime.onMessage.addListener((m, sender) => {
  if (sender.id !== browser.runtime.id || !m) return;
  if (m.type === 'mc-answer') return Promise.resolve(answer(m.id, m.value, m.note));
  if (m.type === 'picked') { const w = MC.picks.get(m.pickId); if (w) { MC.picks.delete(m.pickId); w(m); } return; }
  if (m.type === 'popup-state') return popupState();
  if (m.type === 'popup-control') return popupControl(m);
});
async function popupState() {
  const c = await cfg(); const [active] = await browser.tabs.query({ active: true, currentWindow: true });
  return { tools: Object.keys(HANDLERS).filter(k => k !== 'profile_info' && k !== 'self_update').sort(), connected, lastError, host, version: VERSION, stopped: MC.stopped, settings: c, log: MC.log.slice(-60),
    pending: [...MC.pending.values()].map(({ resolve, ...q }) => q), activeShared: active ? agentTabs.has(active.id) : false, activeId: active?.id, burp,
    agentTabs: (await Promise.all([...agentTabs].map(id => browser.tabs.get(id).catch(() => null)))).filter(Boolean).map(t => ({ id: t.id, title: t.title })) };
}
async function popupControl(m) {
  if (m.action === 'stop') { MC.stopped = true; for (const id of [...MC.pending.keys()]) answer(id, 'deny', 'user pressed STOP'); mcLog('⛔ STOP', true, { kind: 'control', text: 'STOP' }); }
  if (m.action === 'resume') { MC.stopped = false; mcLog('▶ resumed', true, { kind: 'control', text: 'resumed' }); }
  if (m.action === 'share') agentTabs.add(m.tabId);
  if (m.action === 'unshare') agentTabs.delete(m.tabId);
  if (m.action === 'settings') await browser.storage.local.set(m.values);
  if (m.action === 'burp' && host !== 'Tor Browser') { burp = m.proxy; applyBurp(); await browser.storage.local.set({ burp }); mcLog(burp ? `proxy → ${burp.host}:${burp.port}` : 'proxy off', true, { kind: 'control', text: 'proxy' }); }
  refreshBadge(); return true;
}

// ------------------------------------------------------------------ tools
const HANDLERS = {
  async tor_check() {
    // Asked from the extension itself (no page scripting), so Tor Browser's restricted-site protection stays on.
    const r = await fetch('https://check.torproject.org/api/ip', { credentials: 'omit', cache: 'no-store' });
    const j = await r.json();
    return { usingTor: !!j.IsTor, exitIp: j.IP, checkedVia: 'https://check.torproject.org/api/ip' };
  },
  async profile_info() {
    const c = await cfg(); const wins = await browser.windows.getAll({ populate: true });
    const focused = wins.find(w => w.focused); const act = focused?.tabs.find(t => t.active);
    return { label: c.label || '', version: VERSION, engine: 'firefox', host, windows: wins.length, tabs: wins.reduce((n, w) => n + w.tabs.length, 0),
      focused: !!focused, activeTab: act ? `${act.title} (${act.url})` : '', agentTabs: agentTabs.size, allowAllTabs: c.allowAllTabs,
      note: `${host}: input is synthesized in the page (no DevTools protocol); network capture, uploads, emulation and video are unavailable here.` };
  },
  async tabs_list() { const ts = await visibleTabs(); return { allowAllTabs: (await cfg()).allowAllTabs, tabs: ts.map(tabInfo), note: ts.length ? undefined : 'No agent tabs yet: use tab_new.' }; },
  async tab_new({ url, background = false }) {
    const t = await browser.tabs.create({ url: url || 'about:blank', active: !background });
    agentTabs.add(t.id); lastTabId = t.id;
    if (url) await waitLoad(t.id);
    return { ...tabInfo(await browser.tabs.get(t.id)), ...(url && await loadDialog(t.id) ? { warning: LOAD_DIALOG } : {}) };
  },
  async tab_close({ tabId }) { const t = await resolveTab(tabId); await browser.tabs.remove(t.id); return `closed tab ${t.id}`; },
  async tab_activate({ tabId }) { const t = await resolveTab(tabId); await browser.tabs.update(t.id, { active: true }); await browser.windows.update(t.windowId, { focused: true }); return `activated ${t.id}`; },
  async navigate({ tabId, url, timeoutMs = 30000 }) {
    const t = await resolveTab(tabId); const p = waitLoad(t.id, timeoutMs);
    await browser.tabs.update(t.id, { url }); await p; return tabInfo(await browser.tabs.get(t.id));
  },
  async history({ tabId, action, bypassCache }) {
    const t = await resolveTab(tabId); const p = waitLoad(t.id, 20000);
    if (action === 'back') await browser.tabs.goBack(t.id); else if (action === 'forward') await browser.tabs.goForward(t.id); else await browser.tabs.reload(t.id, { bypassCache: !!bypassCache });
    await p; return tabInfo(await browser.tabs.get(t.id));
  },
  async snapshot({ tabId, frameId, maxChars = 25000, includeText = false, viewportOnly = false }) {
    const t = await resolveTab(tabId); const s = await inPage(t, 'snapshot', { maxChars, includeText, viewportOnly }, frameId);
    return `tabId: ${t.id}\nURL: ${s.url}\nTitle: ${s.title}\nViewport: ${s.viewport}  Scroll: ${s.scroll}px\n\n${s.text || '(no interactive elements found)'}`;
  },
  async find(a) { const t = await resolveTab(a.tabId); return inPage(t, 'find', { text: a.text, selector: a.selector, role: a.role, exact: a.exact, limit: a.limit }, a.frameId); },
  async element_info(a) { const t = await resolveTab(a.tabId); return inPage(t, 'info', tgt(a), a.frameId); },
  async get_text(a) { const t = await resolveTab(a.tabId); const s = await inPage(t, 'text', { ...tgt(a), maxChars: a.maxChars }, a.frameId); return `URL: ${s.url}\nTitle: ${s.title}\n\n${s.text}`; },
  async get_html(a) { const t = await resolveTab(a.tabId); const s = await inPage(t, 'html', { ...tgt(a), inner: a.inner, maxChars: a.maxChars }, a.frameId); return trunc(s.html, a.maxChars || 50000); },
  async get_markdown(a) { const t = await resolveTab(a.tabId); const s = await inPage(t, 'markdown', { maxChars: a.maxChars }, a.frameId); return `URL: ${s.url}\nTitle: ${s.title}\n\n${s.markdown}`; },
  async get_links(a) { const t = await resolveTab(a.tabId); return inPage(t, 'links', { filter: a.filter, limit: a.limit }, a.frameId); },
  async extract_tables(a) { const t = await resolveTab(a.tabId); return inPage(t, 'tables', { ...tgt(a), limit: a.limit, maxRows: a.maxRows }, a.frameId); },
  async page_info(a) { const t = await resolveTab(a.tabId); return { tabId: t.id, ...(await inPage(t, 'pageInfo', {}, a.frameId)), dialogPolicy: dialogPolicy.get(t.id)?.mode || (dialogPolicy.has(t.id) ? 'manual' : 'default: Cancel during agent actions') }; },
  async click(a) {
    const t = await resolveTab(a.tabId); const before = t.url;
    const r = await inPage(t, 'synthClick', { ...tgt(a), double: a.double, button: a.button, modifiers: a.modifiers }, a.frameId);
    await settle(t.id); const now = await browser.tabs.get(t.id);
    return `clicked ${a.ref !== undefined ? `[${a.ref}]` : a.selector || `"${a.label}"`} (${r.label || r.tag})${now.url !== before ? `\nnavigated to ${now.url}` : ''}`;
  },
  async hover(a) { const t = await resolveTab(a.tabId); const r = await inPage(t, 'synthHover', tgt(a), a.frameId); return `hovering ${r.label || r.tag}`; },
  async type(a) {
    const t = await resolveTab(a.tabId);
    const r = await inPage(t, 'fill', { ...tgt(a), value: a.text, clear: a.clear }, a.frameId);
    if (a.submit) { await inPage(t, 'key', { key: 'Enter' }, a.frameId); await settle(t.id); }
    return `typed into ${r.label || r.tag}${a.submit ? ' and pressed Enter' : ''}`;
  },
  async press_key({ tabId, key, repeat }) { const t = await resolveTab(tabId); const r = await inPage(t, 'key', { key, repeat }); await settle(t.id, 300); return `pressed ${key}; focus: ${r.focused}`; },
  async select_option(a) {
    const t = await resolveTab(a.tabId);
    const r = await inPage(t, 'select', { ...tgt(a), value: a.value, values: a.values }, a.frameId);
    if (!r.custom) return `selected ${r.selected.map(s => `"${s}"`).join(', ')}`;
    // custom dropdown: open it, then click the best-matching option
    const want = a.value ?? (a.values || [])[0];
    await HANDLERS.click({ ...a, value: undefined, values: undefined });
    let o = { open: false };
    for (let i = 0; i < 16 && !o.ref; i++) { await sleep(250); o = await inPage(t, 'findOption', { value: want }, a.frameId); if (o.open && !o.ref && i >= 4) break; }
    if (!o.ref && !o.open) { // some widgets open only from the keyboard
      await inPage(t, 'key', { key: 'ArrowDown' }, a.frameId).catch(() => {});
      for (let i = 0; i < 4 && !o.ref; i++) { await sleep(300); o = await inPage(t, 'findOption', { value: want }, a.frameId); }
    }
    if (!o.ref && !o.open) { // some widgets filter as you type
      await HANDLERS.type({ tabId: t.id, frameId: a.frameId, text: String(want), clear: false }).catch(() => {});
      for (let i = 0; i < 8 && !o.ref; i++) { await sleep(300); o = await inPage(t, 'findOption', { value: want }, a.frameId); }
    }
    if (!o.ref) throw new Error(o.open ? `dropdown opened but no option like "${want}". Options: ${o.options.join(' | ')}` : 'clicked the dropdown but no option list appeared; take a snapshot and click the option directly');
    await HANDLERS.click({ tabId: t.id, frameId: a.frameId, ref: o.ref });
    return `selected "${o.text}" (custom dropdown)`;
  },
  async set_checked(a) {
    const t = await resolveTab(a.tabId); const want = a.checked !== false;
    const s = await inPage(t, 'state', tgt(a), a.frameId); if (!!s.checked === want) return `already ${want ? 'checked' : 'unchecked'}`;
    await inPage(t, 'synthClick', tgt(a), a.frameId); const s2 = await inPage(t, 'state', tgt(a), a.frameId);
    return !!s2.checked === want ? (want ? 'checked' : 'unchecked') : 'clicked, but state did not change (custom widget? click its label)';
  },
  async fill_form({ tabId, fields = [], submit }) {
    const t = await resolveTab(tabId); const out = [];
    for (const f of fields) {
      const a = { ref: f.ref, selector: f.selector, text: f.label };
      if (Array.isArray(f.value) || (typeof f.value === 'string' && /^(\/|~\/)/.test(f.value))) { out.push(`✗ ${f.label || f.selector}: file uploads are not supported in this browser (needs Chrome DevTools; use Brave/Chrome for uploads)`); continue; }
      const st = await inPage(t, 'state', a).catch(() => ({}));
      if (st.tag === 'SELECT') await inPage(t, 'select', { ...a, value: f.value });
      else if (['checkbox', 'radio'].includes(st.type)) { if (!!st.checked !== !!f.value && f.value !== 'false') await inPage(t, 'synthClick', a); }
      else await inPage(t, 'fill', { ...a, value: f.value });
      out.push(`✓ ${f.label || f.selector || f.ref}`);
    }
    if (submit) { const s = typeof submit === 'string' ? { text: submit } : { ref: submit.ref, selector: submit.selector, text: submit.label }; await inPage(t, 'synthClick', s); await settle(t.id); out.push('submitted'); }
    return out.join('\n');
  },
  async scroll(a) {
    const t = await resolveTab(a.tabId);
    if (hasTarget(a)) { await inPage(t, 'scrollInto', { ...tgt(a), block: a.block }, a.frameId); return 'scrolled element into view'; }
    const r = await inPage(t, 'scrollBy', { dx: a.dx, dy: a.dy, to: a.to }, a.frameId); return `scrollY=${r.scrollY} of ${r.max}`;
  },
  async highlight(a) { const t = await resolveTab(a.tabId); await inPage(t, 'highlight', { ...tgt(a), ms: a.ms }, a.frameId); return 'highlighted'; },
  async wait_for({ tabId, frameId, text, textGone, selector, selectorGone, urlContains, timeoutMs = 30000 }) {
    const t = await resolveTab(tabId); const end = Date.now() + timeoutMs;
    while (Date.now() < end) { try { if (await inPage(t, 'check', { text, textGone, selector, selectorGone, urlContains }, frameId)) return 'condition met'; } catch { /* navigating */ } await sleep(250); }
    throw new Error(`timed out after ${timeoutMs}ms waiting for ${JSON.stringify({ text, textGone, selector, selectorGone, urlContains })}; the page may use different wording: take a snapshot instead of waiting again`);
  },
  async wait({ ms = 1000 }) { await sleep(Math.min(ms, 120000)); return `waited ${ms}ms`; },
  async screenshot(a) {
    const t = await resolveTab(a.tabId);
    if (!t.active) { await browser.tabs.update(t.id, { active: true }); await sleep(300); }
    if (hasTarget(a)) await inPage(t, 'scrollInto', tgt(a));
    const format = a.format === 'jpeg' ? 'jpeg' : 'png';
    const url = await browser.tabs.captureVisibleTab(t.windowId, { format, quality: a.quality || 80 });
    return { __image: true, data: url.split(',')[1], mimeType: `image/${format}`, note: a.fullPage ? 'fullPage is not available in Firefox: this is the visible viewport' : undefined };
  },
  async screenshot_marked({ tabId }) {
    const t = await resolveTab(tabId);
    if (!t.active) { await browser.tabs.update(t.id, { active: true }); await sleep(300); }
    const snap = await inPage(t, 'marks', {}); await sleep(80);
    try { const url = await browser.tabs.captureVisibleTab(t.windowId, { format: 'png' }); return { __image: true, data: url.split(',')[1], mimeType: 'image/png', note: `Numbers on the image = refs.\n${snap.text}` }; }
    finally { await inPage(t, 'marksClear').catch(() => {}); }
  },
  // <dev-only>
  async evaluate(a) {
    const t = await resolveTab(a.tabId);
    const v = await inPage(t, 'pageEval', { expression: a.expression, fn: a.function, ...tgt(a) });
    const s = typeof v === 'string' ? v : JSON.stringify(v, null, 1);
    return trunc(s ?? 'undefined', a.maxChars || 30000);
  },
  // </dev-only>
  async http_request(a) {
    const t = await resolveTab(a.tabId);
    const r = await inPage(t, 'pageFetch', { url: new URL(a.url, t.url).href, method: a.method, headers: a.headers, body: a.body, credentials: a.credentials, maxChars: a.maxChars });
    return r;
  },
  async cookies_get({ tabId, url, name }) {
    const t = await resolveTab(tabId); const u = url || t.url;
    const all = await browser.cookies.getAll({ url: u, firstPartyDomain: null, ...(name ? { name } : {}) });   // firstPartyDomain:null = all isolation keys (Tor Browser)
    return all.map(c => ({ name: c.name, value: c.value.length > 80 ? c.value.slice(0, 80) + '…' : c.value, domain: c.domain, path: c.path, httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite, session: c.session }));
  },
  async storage(a) { const t = await resolveTab(a.tabId); return inPage(t, 'storage', { kind: a.kind, action: a.action, key: a.key, value: a.value }, a.frameId); },
  async dialog_policy({ tabId, mode, promptText = '' }) {
    const t = await resolveTab(tabId);
    if (mode === 'manual') { await inPage(t, 'dialogs', { manual: true }); dialogPolicy.set(t.id, { manual: true }); return 'dialogs left to the browser: only the user can answer them'; }
    const pol = { mode, promptText }; await inPage(t, 'dialogs', pol); dialogPolicy.set(t.id, pol);
    return `alert/confirm/prompt will be ${mode === 'accept' ? 'accepted' : 'dismissed'} automatically in tab ${t.id} (also after navigation); read them with handle_dialog`;
  },
  async handle_dialog({ tabId }) {
    const t = await resolveTab(tabId); const l = await inPage(t, 'dialogLog', { clear: true });
    return l.length ? l : 'no dialogs recorded. In Firefox a dialog cannot be answered after it opened: set dialog_policy accept|dismiss before the action; dialogs then never block and are listed here.';
  },
  async request_approval({ tabId, title, detail, timeoutMs }) { const t = tabId ? await resolveTab(tabId).catch(() => null) : null; const r = await askUser({ title: title || 'Approve the next step?', detail, tabId: t?.id ?? lastTabId ?? undefined, timeoutMs }); return { approved: r.approved, note: r.note }; },
  async ask_user({ tabId, question, choices, timeoutMs }) {
    const t = tabId ? await resolveTab(tabId).catch(() => null) : null;
    const ch = Array.isArray(choices) && choices.length ? choices.slice(0, 6).map((c, i) => [String(c), String(c), i === 0]) : undefined;
    const r = await askUser({ kind: 'question', title: question, tabId: t?.id ?? lastTabId ?? undefined, choices: ch, timeoutMs: timeoutMs || 600000 }); return { answer: r.value, note: r.note };
  },
  async handoff({ tabId, message, timeoutMs }) {
    const t = await resolveTab(tabId); await browser.tabs.update(t.id, { active: true }); await browser.windows.update(t.windowId, { focused: true });
    const r = await askUser({ kind: 'handoff', title: message || 'Please complete this step (login, CAPTCHA…), then press Done.', tabId: t.id, timeoutMs });
    if (r.value === 'autopilot') throw new Error('🤖 autopilot is ON: no human is watching, so login/CAPTCHA/2FA handoffs cannot be done. Skip this step, record it as blocked-on-human, and move on. Do NOT retry or loop on it.');
    if (r.value === 'timeout') throw new Error('user did not finish the handoff in time');
    if (!r.approved) throw new Error(`user cancelled the task${r.note ? `: “${r.note}”` : ''}`);
    return `user finished${r.note ? ` and says: “${r.note}”` : ''}. Tab is now at ${(await browser.tabs.get(t.id)).url}. Take a new snapshot.`;
  },
  async scope_all({ enable }) { return 'Firefox/Tor has no scope guard: every domain is always in scope here' + (enable === false ? ' (nothing to turn off)' : ''); },
  async scope_get() { return 'Firefox/Tor has no scope guard: every domain is in scope'; },
  async autopilot({ enable }) {
    const c = await cfg();
    if (enable === undefined) return `autopilot is ${c.autopilot ? 'ON' : 'OFF'}`;
    if (enable && !c.autopilot) {
      const r = await askUser({ title: 'Turn on AUTOPILOT? Agents will never ask you again (approvals auto-yes, questions auto-answered, handoffs fail fast). Scope rules still apply.', tabId: lastTabId ?? undefined });
      if (!r.approved) throw new Error('user declined autopilot');
    }
    await browser.storage.local.set({ autopilot: !!enable }); mcLog(`autopilot ${enable ? 'ON' : 'OFF'}`, true, { kind: 'control', text: `autopilot ${enable ? 'ON' : 'OFF'}` });
    return `autopilot ${enable ? 'ON: no more prompts' : 'OFF'}`;
  },
  async notify_user({ title = 'Agent Bridge', message }) { await browser.notifications.create({ type: 'basic', iconUrl: 'icons/icon128.png', title, message: String(message).slice(0, 500) }); return 'notification shown'; },
  async pick_element({ tabId, message, timeoutMs = 120000 }) {
    const t = await resolveTab(tabId); await browser.tabs.update(t.id, { active: true });
    const pickId = Math.random().toString(36).slice(2); const p = new Promise(r => MC.picks.set(pickId, r));
    await inPage(t, 'pickStart', { pickId, message });
    const res = await Promise.race([p, sleep(timeoutMs).then(() => ({ timeout: true }))]); MC.picks.delete(pickId);
    if (res.timeout) throw new Error('user did not pick an element in time');
    if (res.cancelled) throw new Error('user cancelled the element picker');
    return res.result;
  },
  async self_update() { return 'Firefox extension: reload it from about:debugging, or reinstall the .xpi (agent-bridge build-xpi)'; },
};

refreshBadge();
connect();
