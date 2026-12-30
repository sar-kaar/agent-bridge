// Agent Bridge — background service worker.
// Connects to the local hub (ws://127.0.0.1:18765) and executes agent commands,
// but ONLY on tabs inside the "Agent" tab group (unless the user enables "allow all tabs").
const DEFAULT_HUB = 'ws://127.0.0.1:18765/ext';
const GROUP_TITLE = 'Agent';
const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];

let ws = null, connecting = false, lastTabId = null, lastError = '';
const attached = new Set();
const TABSTATE = new Map();     // tabId -> per-tab debugger state (console, network, dialogs, routes...)

const cfg = () => chrome.storage.local.get({ hubUrl: DEFAULT_HUB, token: '', allowAllTabs: false, browserId: '', label: '' });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function setBadge(text, color = '#7c3aed') {
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color });
}

// Agent-only browsers (Tor / headless agent-browser) ship a defaults.json: label + all tabs controllable.
const defaultsReady = fetch(chrome.runtime.getURL('defaults.json')).then(r => r.ok ? r.json() : null).catch(() => null).then(async d => {
  if (!d) return;
  const cur = await chrome.storage.local.get({ label: '', defaultsApplied: false });
  if (!cur.defaultsApplied) await chrome.storage.local.set({ label: cur.label || d.label || '', allowAllTabs: !!d.allowAllTabs, defaultsApplied: true });
});
function browserName() {
  const brands = (navigator.userAgentData?.brands || []).map(b => b.brand);
  const ua = navigator.userAgent;
  if (navigator.brave || brands.includes('Brave')) return 'Brave';
  if (brands.includes('Microsoft Edge') || /Edg\//.test(ua)) return 'Edge';
  if (brands.includes('Opera') || /OPR\//.test(ua)) return 'Opera';
  if (/Vivaldi/.test(ua)) return 'Vivaldi';
  if (brands.includes('Google Chrome')) return 'Chrome';
  if (brands.includes('Chromium')) return 'Chromium';
  return 'Chromium-based';
}

// ---------------- connection ----------------
let retryTimer = null, backoff = 1000;
function scheduleReconnect() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => { retryTimer = null; connect(); }, backoff);
  backoff = Math.min(backoff * 2, 30000);
}
async function connect() {
  if (connecting || (ws && ws.readyState <= 1)) return;
  connecting = true;
  try { await openSocket(); } finally { if (!ws) connecting = false; }
}
async function openSocket() {
  await defaultsReady;
  let c = await cfg();
  if (!c.token && await autoPair()) c = await cfg();
  if (!c.token) { setBadge('KEY', '#b45309'); lastError = lastError || 'No token set'; return; }
  let host;
  try { host = new URL(c.hubUrl).hostname; } catch { lastError = 'Bad hub URL'; return; }
  if (!LOCAL_HOSTS.includes(host)) { lastError = 'Hub URL must be on 127.0.0.1/localhost'; setBadge('ERR', '#b91c1c'); return; }
  let id = c.browserId;
  if (!id) { id = crypto.randomUUID().slice(0, 8); await chrome.storage.local.set({ browserId: id }); }
  let sock;
  try { sock = new WebSocket(c.hubUrl); } catch (e) { lastError = String(e); return; }
  ws = sock;
  sock.onopen = () => {
    sock.send(JSON.stringify({ type: 'hello', role: 'extension', token: c.token,
      browser: { id, name: browserName(), label: c.label, version: (navigator.userAgent.match(/Chrom(?:e|ium)\/([\d.]+)/) || [])[1] || '' } }));
  };
  sock.onmessage = (ev) => { let m; try { m = JSON.parse(ev.data); } catch { return; } onMessage(m); };
  sock.onclose = (ev) => {
    connecting = false; if (ws === sock) ws = null;
    lastError = ev.code === 4001 ? 'Hub rejected token' : (ev.code === 1006 ? 'Hub not reachable' : `closed ${ev.code} ${ev.reason}`);
    if (ev.code === 4001) autoPair(true);
    setBadge(ev.code === 4001 ? 'KEY' : '', '#b45309');
    if (ev.code !== 4000) scheduleReconnect();   // 4000 = replaced by a newer connection of ours
  };
  sock.onerror = () => {};
}

// Ask the local native host (com.agentbridge.pair, reachable only by this extension's fixed ID) for the token.
let pairing = false;
async function autoPair(replace = false) {
  if (pairing) return false; pairing = true;
  try {
    const r = await chrome.runtime.sendNativeMessage('com.agentbridge.pair', { get: 'token' });
    if (r?.token) {
      const cur = (await cfg()).token;
      if (r.token !== cur || !replace) {
        selfWrite = !replace;                       // first pairing: connect() continues itself
        await chrome.storage.local.set({ token: r.token }); lastError = ''; return true;
      }
    } else lastError = 'Auto-pair failed: ' + (r?.error || 'no token');
  } catch (e) {
    lastError = 'Auto-pair unavailable (run: agent-bridge pair). Paste token manually.';
  } finally { pairing = false; }
  return false;
}

function reply(obj) { try { ws?.send(JSON.stringify(obj)); } catch {} }

async function onMessage(m) {
  if (m.type === 'welcome') { connecting = false; lastError = ''; backoff = 1000; setBadge('ON'); globalThis.badge?.(); return; }
  if (m.type === 'ping') { reply({ type: 'pong' }); return; }
  if (m.id === undefined || !m.op) return;
  const params = m.params || {};
  const quiet = ['profile_info', 'mc_state', 'watch_wait', 'video_frames', 'self_update'].includes(m.op);
  try {
    const h = HANDLERS[m.op];
    if (!h) throw new Error(`unknown op ${m.op}`);
    const note = await globalThis.agentGate(m.op, params);
    let result = await h(params);
    if (note) result = typeof result === 'string' ? result + note : (result && typeof result === 'object' && !Array.isArray(result) ? { ...result, approval: note.trim() } : result);
    if (!quiet) globalThis.agentLog({ kind: 'op', ok: true, text: `${m.op} ${JSON.stringify(params).slice(0, 140)}` });
    reply({ id: m.id, result });
  } catch (e) {
    if (!quiet) globalThis.agentLog({ kind: 'op', ok: false, text: `${m.op} ✗ ${String(e?.message || e).slice(0, 160)}` });
    reply({ id: m.id, error: String(e?.message || e) });
  }
}

chrome.alarms.create('agent-bridge-reconnect', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(a => { if (a.name === 'agent-bridge-reconnect') connect(); });
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
let selfWrite = false;
chrome.storage.onChanged.addListener((ch) => {
  if (selfWrite) { selfWrite = false; return; }
  if (ch.token || ch.hubUrl || ch.label) { try { ws?.close(); } catch {} ws = null; connecting = false; setTimeout(connect, 200); }
});
chrome.runtime.onMessage.addListener((msg, _s, respond) => {
  if (msg === 'status') { respond({ connected: !!ws && ws.readyState === 1 && !lastError, error: lastError, name: browserName() }); return; }
  if (msg === 'reconnect') { if (!(ws && ws.readyState === 1)) { backoff = 1000; connect(); } respond(true); }
});
connect();

// ---------------- tab access control ----------------
async function agentGroupIds() {
  return new Set((await chrome.tabGroups.query({ title: GROUP_TITLE })).map(g => g.id));
}
async function isAllowed(tab) {
  if ((await cfg()).allowAllTabs) return true;
  return (await agentGroupIds()).has(tab.groupId);
}
async function agentTabs() {
  const all = await chrome.tabs.query({});
  if ((await cfg()).allowAllTabs) return all;
  const ids = await agentGroupIds();
  return all.filter(t => ids.has(t.groupId));
}
async function resolveTab(tabId) {
  let tab = null;
  if (tabId !== undefined && tabId !== null) {
    tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error(`tab ${tabId} not found`);
  } else {
    if (lastTabId !== null) tab = await chrome.tabs.get(lastTabId).catch(() => null);
    if (!tab || !(await isAllowed(tab))) {
      const ts = await agentTabs();
      tab = ts.find(t => t.active) || ts[0] || null;
    }
    if (!tab) throw new Error('No agent tab. Call tab_new, or ask the user to drag a tab into the "Agent" tab group.');
  }
  if (!(await isAllowed(tab))) throw new Error(`tab ${tab.id} is not in the "${GROUP_TITLE}" tab group, so the user has not shared it. Use tab_new, or ask the user to drag it into the group.`);
  if (/^(chrome|brave|edge|about|chrome-extension|devtools):/.test(tab.url || '') && !/^about:blank/.test(tab.url)) {
    // allowed to navigate away, but not to script
    tab.__restricted = true;
  }
  lastTabId = tab.id;
  return tab;
}
async function addToAgentGroup(tab) {
  const groups = await chrome.tabGroups.query({ title: GROUP_TITLE, windowId: tab.windowId });
  if (groups.length) await chrome.tabs.group({ tabIds: [tab.id], groupId: groups[0].id });
  else {
    const gid = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
    await chrome.tabGroups.update(gid, { title: GROUP_TITLE, color: 'purple' });
  }
}
function waitLoad(tabId, timeout = 30000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (done) return; done = true; chrome.tabs.onUpdated.removeListener(l); clearTimeout(t); clearInterval(poll); resolve(); };
    const l = (id, ch) => { if (id === tabId && ch.status === 'complete') finish(); };
    chrome.tabs.onUpdated.addListener(l);
    const t = setTimeout(finish, timeout);
    let poll; setTimeout(() => { poll = setInterval(async () => {
      const tb = await chrome.tabs.get(tabId).catch(() => null);
      if (!tb || tb.status === 'complete') finish();
    }, 250); }, 600);
  });
}
const tabInfo = (t) => ({ tabId: t.id, title: t.title, url: t.url, active: t.active, windowId: t.windowId, status: t.status });

// =====================================================================
// Debugger engine: trusted input, console, network, dialogs, routes, emulation
// =====================================================================
const cdp = async (tabId, method, params = {}) => {
  try { return await chrome.debugger.sendCommand({ tabId }, method, params); }
  catch (e) {
    if (!/not attached/i.test(String(e?.message))) throw e;
    attached.delete(tabId); await dbg(tabId);            // debugger went away (STOP, user cancel): reattach once
    return chrome.debugger.sendCommand({ tabId }, method, params);
  }
};
const cdpTry = (tabId, method, params) => cdp(tabId, method, params).catch(() => null);

function S(tabId) {
  let s = TABSTATE.get(tabId);
  if (!s) {
    s = { console: [], net: new Map(), ws: [], inflight: new Set(), lastNet: Date.now(), dialog: null, dialogPolicy: 'manual',
      dialogWaiters: new Set(), fileChooserWaiter: null, dragWaiter: null, routes: [], routeSeq: 0, fetchOn: false };
    TABSTATE.set(tabId, s);
  }
  return s;
}
async function dbg(tabId) {
  if (attached.has(tabId)) return;
  try { await chrome.debugger.attach({ tabId }, '1.3'); }
  catch (e) { if (!/already attached/i.test(String(e?.message))) throw new Error(`cannot attach to tab ${tabId}: ${e?.message || e}`); }
  attached.add(tabId); S(tabId);
  for (const d of ['Runtime.enable', 'Log.enable', 'Network.enable', 'Page.enable']) await cdpTry(tabId, d);
}
chrome.debugger.onDetach.addListener((src) => { attached.delete(src.tabId); const s = TABSTATE.get(src.tabId); if (s) { s.fetchOn = false; s.routes = []; } });
chrome.tabs.onRemoved.addListener((id) => { attached.delete(id); TABSTATE.delete(id); if (lastTabId === id) lastTabId = null; });
const cap = (arr, item, n = 500) => { arr.push(item); if (arr.length > n) arr.splice(0, arr.length - n); };
const argText = (a) => a.value !== undefined ? (typeof a.value === 'string' ? a.value : JSON.stringify(a.value)) : (a.unserializableValue || a.description || a.type);
const t0 = () => new Date().toISOString().slice(11, 23);

chrome.debugger.onEvent.addListener((src, method, p) => {
  const id = src.tabId; const s = TABSTATE.get(id); if (!s) return;
  switch (method) {
    case 'Runtime.consoleAPICalled': cap(s.console, { t: t0(), level: p.type, text: p.args.map(argText).join(' ').slice(0, 3000) }); break;
    case 'Runtime.exceptionThrown': cap(s.console, { t: t0(), level: 'exception', text: (p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || '').slice(0, 3000) }); break;
    case 'Log.entryAdded': cap(s.console, { t: t0(), level: p.entry.level, text: `${p.entry.text} ${p.entry.url || ''}`.slice(0, 3000) }); break;
    case 'Network.requestWillBeSent': {
      s.net.set(p.requestId, { requestId: p.requestId, t: t0(), method: p.request.method, url: p.request.url, type: p.type, requestHeaders: p.request.headers,
        hasPostData: !!p.request.hasPostData, initiator: p.initiator?.type, redirectedFrom: p.redirectResponse ? p.redirectResponse.url : undefined });
      if (s.net.size > 1000) s.net.delete(s.net.keys().next().value);
      s.inflight.add(p.requestId); s.lastNet = Date.now(); break;
    }
    case 'Network.responseReceived': {
      const r = s.net.get(p.requestId);
      if (r) Object.assign(r, { status: p.response.status, statusText: p.response.statusText, mime: p.response.mimeType, responseHeaders: p.response.headers,
        remote: p.response.remoteIPAddress ? `${p.response.remoteIPAddress}:${p.response.remotePort}` : undefined, protocol: p.response.protocol, fromCache: p.response.fromDiskCache || undefined });
      s.lastNet = Date.now(); break;
    }
    case 'Network.loadingFinished': { const r = s.net.get(p.requestId); if (r) r.size = p.encodedDataLength; s.inflight.delete(p.requestId); s.lastNet = Date.now(); break; }
    case 'Network.loadingFailed': { const r = s.net.get(p.requestId); if (r) r.failed = p.errorText + (p.blockedReason ? ` (${p.blockedReason})` : ''); s.inflight.delete(p.requestId); s.lastNet = Date.now(); break; }
    case 'Network.webSocketCreated': cap(s.ws, { t: t0(), event: 'open', url: p.url, requestId: p.requestId }); break;
    case 'Network.webSocketFrameSent': cap(s.ws, { t: t0(), event: 'sent', requestId: p.requestId, data: String(p.response.payloadData).slice(0, 5000) }); break;
    case 'Network.webSocketFrameReceived': cap(s.ws, { t: t0(), event: 'recv', requestId: p.requestId, data: String(p.response.payloadData).slice(0, 5000) }); break;
    case 'Network.webSocketClosed': cap(s.ws, { t: t0(), event: 'close', requestId: p.requestId }); break;
    case 'Page.javascriptDialogOpening': {
      s.dialog = { type: p.type, message: p.message, defaultPrompt: p.defaultPrompt, url: p.url };
      cap(s.console, { t: t0(), level: 'dialog', text: `${p.type}: ${p.message}` });
      if (s.dialogPolicy !== 'manual') cdpTry(id, 'Page.handleJavaScriptDialog', { accept: s.dialogPolicy === 'accept', promptText: s.dialogPromptText || p.defaultPrompt || '' });
      for (const w of s.dialogWaiters) w({ ...s.dialog, autoHandled: s.dialogPolicy !== 'manual' ? s.dialogPolicy : undefined });
      s.dialogWaiters.clear(); break;
    }
    case 'Page.javascriptDialogClosed': s.dialog = null; break;
    case 'Page.fileChooserOpened': if (s.fileChooserWaiter) { s.fileChooserWaiter(p); s.fileChooserWaiter = null; } break;
    case 'Input.dragIntercepted': if (s.dragWaiter) { s.dragWaiter(p.data); s.dragWaiter = null; } break;
    case 'Fetch.requestPaused': onRequestPaused(id, s, p); break;
  }
});

// ---------- request interception (routes) ----------
const globRe = (g) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
const b64enc = (str) => { const b = new TextEncoder().encode(str); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
const b64dec = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64), c => c.charCodeAt(0)));
const hdrList = (o) => Object.entries(o || {}).map(([name, value]) => ({ name, value: String(value) }));
async function syncFetch(tabId) {
  const s = S(tabId);
  if (!s.routes.length) { if (s.fetchOn) { await cdpTry(tabId, 'Fetch.disable'); s.fetchOn = false; } return; }
  const patterns = s.routes.map(r => ({ urlPattern: r.urlPattern, requestStage: r.stage, ...(r.resourceType ? { resourceType: r.resourceType } : {}) }));
  await cdp(tabId, 'Fetch.enable', { patterns }); s.fetchOn = true;
}
async function onRequestPaused(tabId, s, p) {
  const isResp = p.responseStatusCode !== undefined || p.responseErrorReason !== undefined;
  const rule = s.routes.find(r => r.stage === (isResp ? 'Response' : 'Request') && r.re.test(p.request.url) && (!r.method || r.method.toUpperCase() === p.request.method) && (!r.resourceType || r.resourceType === p.resourceType));
  try {
    if (!rule) return void await cdp(tabId, isResp ? 'Fetch.continueResponse' : 'Fetch.continueRequest', { requestId: p.requestId });
    rule.hits++;
    if (rule.action === 'block') return void await cdp(tabId, 'Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' });
    if (rule.action === 'fulfill') return void await cdp(tabId, 'Fetch.fulfillRequest', { requestId: p.requestId, responseCode: rule.status || 200,
      responseHeaders: hdrList({ 'Content-Type': rule.contentType || 'application/json', ...(rule.headers || {}) }), body: b64enc(rule.body ?? '') });
    if (rule.action === 'modify' && !isResp) {
      const headers = { ...p.request.headers, ...(rule.setHeaders || {}) };
      for (const h of rule.removeHeaders || []) for (const k of Object.keys(headers)) if (k.toLowerCase() === h.toLowerCase()) delete headers[k];
      return void await cdp(tabId, 'Fetch.continueRequest', { requestId: p.requestId, url: rule.url, method: rule.newMethod,
        postData: rule.postData !== undefined ? b64enc(rule.postData) : undefined, headers: hdrList(headers) });
    }
    if (rule.action === 'modify' && isResp) {
      const b = await cdp(tabId, 'Fetch.getResponseBody', { requestId: p.requestId });
      let body = b.base64Encoded ? b64dec(b.body) : b.body;
      for (const [find, repl] of rule.replace || []) body = body.split(find).join(repl);
      const headers = Object.fromEntries((p.responseHeaders || []).filter(h => !/^content-length$|^content-encoding$/i.test(h.name)).map(h => [h.name, h.value]));
      Object.assign(headers, rule.setHeaders || {});
      return void await cdp(tabId, 'Fetch.fulfillRequest', { requestId: p.requestId, responseCode: rule.status || p.responseStatusCode, responseHeaders: hdrList(headers), body: b64enc(body) });
    }
    await cdp(tabId, isResp ? 'Fetch.continueResponse' : 'Fetch.continueRequest', { requestId: p.requestId });
  } catch (e) {
    cap(s.console, { t: t0(), level: 'agent-bridge', text: `route error for ${p.request.url}: ${e.message}` });
    cdpTry(tabId, isResp ? 'Fetch.continueResponse' : 'Fetch.continueRequest', { requestId: p.requestId });
  }
}

// ---------- page-side calls ----------
// Custom dropdowns (Workday prompts, React-Select, MUI…): open the widget, then find the option even when the list
// is virtualized (only the rows in view exist) or nested ("Category > Item"; Workday's "How did you hear about us"),
// falling back to the widget's own search box (type + Enter).
async function pickCustomOption(t, a, want) {
  const fid = a.frameId, target = { tabId: t.id, frameId: fid, ref: a.ref, selector: a.selector, label: a.label };
  const path = want.includes('>') ? want.split('>').map(x => x.trim()).filter(Boolean) : [want];
  const seen = new Set();
  async function locate(v, allowSearch) {
    let o = await scanFor(v, true);
    if (!o.ref && o.open) o = await scanFor(v, false);
    if (!o.ref && allowSearch) o = await searchFor(v);
    return o;
  }
  // strict pass first (exact / prefix / substring), so a loose word match in the rows on screen ("Career Fair")
  // never wins over the real option further down a virtualized list ("Career Site")
  async function scanFor(v, strict) {
    const find = (x) => inPage(t, 'findOption', { value: x, strict }, fid).catch(() => ({ open: false }));
    let o = { open: false };
    for (let i = 0; i < 12 && !o.ref; i++) { o = await find(v); if (o.ref || (o.open && i >= 3)) break; await sleep(250); }
    if (o.ref) return o;
    (o.options || []).forEach(x => seen.add(x));
    if (o.open) {   // virtualized list: walk it
      await inPage(t, 'scrollOptions', { reset: true }, fid).catch(() => {});
      for (let i = 0; i < 60; i++) {
        const m = await inPage(t, 'scrollOptions', {}, fid).catch(() => ({ moved: false }));
        await sleep(120); o = await find(v); if (o.ref) return o;
        (o.options || []).forEach(x => seen.add(x));
        if (!m.moved) break;
      }
      await inPage(t, 'scrollOptions', { reset: true }, fid).catch(() => {});
    }
    return o;
  }
  async function searchFor(v) {   // widgets that filter as you type (Workday searches on Enter)
    const find = (x) => inPage(t, 'findOption', { value: x }, fid).catch(() => ({ open: false }));
    let o = { open: false };
    {
      await HANDLERS.type({ ...target, text: v, clear: true }).catch(() => {});
      for (let i = 0; i < 6 && !o.ref; i++) { await sleep(300); o = await find(v); }
      if (!o.ref) { await HANDLERS.press_key({ tabId: t.id, key: 'Enter' }).catch(() => {}); for (let i = 0; i < 10 && !o.ref; i++) { await sleep(300); o = await find(v); } }
    }
    return o;
  }
  let o = await inPage(t, 'findOption', { value: path[0] }, fid).catch(() => ({ open: false }));
  if (!o.open) { await HANDLERS.click(target); await sleep(300); }
  const picked = [];
  for (let lvl = 0; lvl < path.length; lvl++) {
    const v = path[lvl], last = lvl === path.length - 1;
    o = await locate(v, lvl === 0);
    if (!o.ref && !o.open && !seen.size && lvl === 0) {   // some widgets open only from the keyboard
      await inPage(t, 'focus', tgt(target), fid).catch(() => {});
      await HANDLERS.press_key({ tabId: t.id, key: 'ArrowDown' }).catch(() => {});
      await sleep(300); o = await locate(v, true);
    }
    if (!o.ref) throw new Error(o.open || seen.size ? `dropdown opened but no option like "${v}". Options seen: ${[...seen].slice(0, 40).join(' | ')}${path.length === 1 ? ' — for a nested list use "Category > Item"' : ''}` : 'clicked the dropdown but no option list appeared; take a snapshot and click the option directly');
    await HANDLERS.click({ tabId: t.id, frameId: fid, ref: o.ref }); picked.push(o.text);
    if (last && o.submenu && !o.exact) {   // matched a category, not the item itself: look inside it
      await sleep(400); const inner = await locate(v, false);
      if (inner.ref && inner.text !== o.text) { await HANDLERS.click({ tabId: t.id, frameId: fid, ref: inner.ref }); picked.push(inner.text); }
    } else if (!last) await sleep(400);
  }
  return `selected "${picked.join(' > ')}" (custom dropdown)`;
}

// ----- save_click: catch a file the page saves from JS (FileSaver/<a download> blobs, showSaveFilePicker) or a
// browser download it starts, so no native Save dialog ever opens. Runs in the page's MAIN world.
function abSaveHook(timeoutMs) {
  window.__abSaved = null; window.__abArmed = Date.now() + timeoutMs;
  if (window.__abSaveHooked) return true;
  window.__abSaveHooked = true;
  const armed = () => Date.now() < window.__abArmed;
  const toB64 = async (blob) => { const u = new Uint8Array(await blob.arrayBuffer()); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
  const grab = async (name, blob, how) => { window.__abSaved = { pending: true }; try { window.__abSaved = { name, type: blob.type, size: blob.size, b64: await toB64(blob), how }; } catch (e) { window.__abSaved = { error: String(e && e.message || e) }; } };
  const handleA = (a) => {
    if (!armed() || !a.href) return false;
    const href = a.href, inline = /^(blob|data):/.test(href);
    if (!a.hasAttribute('download') && !inline) return false;
    let name = a.getAttribute('download') || ''; if (!name && !inline) try { name = decodeURIComponent(new URL(href).pathname.split('/').pop()); } catch {}
    window.__abArmed = 0;
    if (inline) fetch(href).then(r => r.blob()).then(b => grab(name || 'download', b, 'link'), e => { window.__abSaved = { error: 'could not read ' + href.slice(0, 40) + ': ' + e }; });
    else window.__abSaved = { url: href, name, how: 'link' };
    return true;
  };
  const oClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () { if (handleA(this)) return; return oClick.call(this); };
  const oDispatch = EventTarget.prototype.dispatchEvent;
  EventTarget.prototype.dispatchEvent = function (ev) { if (this instanceof HTMLAnchorElement && ev && ev.type === 'click' && handleA(this)) return false; return oDispatch.call(this, ev); };
  document.addEventListener('click', (e) => { const a = e.target && e.target.closest && e.target.closest('a[href]'); if (a && handleA(a)) e.preventDefault(); }, true);
  if (window.showSaveFilePicker) {
    const oPick = window.showSaveFilePicker;
    window.showSaveFilePicker = async function (opts = {}) {
      if (!armed()) return oPick.call(this, opts);
      window.__abArmed = 0;
      const name = opts.suggestedName || 'download', chunks = [];
      const add = (d) => { if (d && d.type === 'write') d = d.data; if (d == null || (d && (d.type === 'seek' || d.type === 'truncate'))) return; chunks.push(d instanceof Blob ? d : new Blob([d])); };
      const mk = () => { const w = new WritableStream({ write: add, close: () => grab(name, new Blob(chunks), 'save-picker') }); w.write = async (d) => add(d); w.seek = async () => {}; w.truncate = async () => {}; w.close = async () => grab(name, new Blob(chunks), 'save-picker'); return w; };
      return { kind: 'file', name, createWritable: async () => mk(), getFile: async () => new File(chunks, name), queryPermission: async () => 'granted', requestPermission: async () => 'granted', isSameEntry: async () => false };
    };
  }
  return true;
}

async function inPage(tab, op, args = {}, frameId) {
  if (tab.__restricted) throw new Error(`cannot script browser-internal page ${tab.url}; navigate somewhere first`);
  const pend = TABSTATE.get(tab.id)?.dialog;
  if (pend) throw new Error(`a JavaScript ${pend.type} is open ("${pend.message}"); call handle_dialog first (touching the page now would dismiss it)`);
  const target = { tabId: tab.id, ...(frameId ? { frameIds: [frameId] } : {}) };
  await chrome.scripting.executeScript({ target, files: ['page.js'] });
  const [r] = await chrome.scripting.executeScript({ target, func: (o, a) => globalThis.__agentOp(o, a), args: [op, args] });
  const res = r?.result;
  if (!res) throw new Error('page did not answer (navigating, or frame gone?)');
  if (res.__error) throw new Error(res.__error);
  return res.__ok;
}
const tgt = (a) => ({ ref: a.ref, selector: a.selector, text: a.label });
const hasTarget = (a) => a.ref !== undefined || !!a.selector || !!a.label;

// Run trusted input; if a JS dialog opens meanwhile, return it instead of hanging.
async function withDialogGuard(tabId, fn) {
  const s = S(tabId); let waiter;
  const dialogP = new Promise(r => { waiter = r; s.dialogWaiters.add(r); });
  const res = await Promise.race([fn().then(() => null), dialogP]);
  s.dialogWaiters.delete(waiter);
  return res;
}
const dialogNote = (d) => d ? `\n⚠ JavaScript ${d.type} opened: "${d.message}"${d.autoHandled ? ` (auto-${d.autoHandled}ed by dialog policy)` : ' — call handle_dialog to accept or dismiss it'}` : '';

// Last pointer position, so a humanized move starts where the cursor actually is.
let lastMouse = { x: 0, y: 0 };
const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
// Move the real (trusted) pointer from its last position to x,y along a short eased arc with
// small jitter and per-step delays, so movement-aware bot detection and hover-reveal menus see a
// human-like path instead of a teleport. Used when a tool is called with human:true.
async function humanMoveTo(tabId, x, y, modifiers = 0) {
  const from = lastMouse;
  const dist = Math.hypot(x - from.x, y - from.y);
  const steps = Math.max(5, Math.min(26, Math.round(dist / 16)));
  const bow = Math.min(45, dist * 0.18);
  const mx = (from.x + x) / 2 + (Math.random() - 0.5) * bow;
  const my = (from.y + y) / 2 + (Math.random() - 0.5) * bow;
  for (let i = 1; i <= steps; i++) {
    const t = ease(i / steps), u = 1 - t;
    let px = u * u * from.x + 2 * u * t * mx + t * t * x;
    let py = u * u * from.y + 2 * u * t * my + t * t * y;
    if (i < steps) { px += (Math.random() - 0.5) * 1.6; py += (Math.random() - 0.5) * 1.6; }
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, modifiers });
    await sleep(6 + Math.random() * 12);
  }
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers });
  lastMouse = { x, y };
}
// Chrome does not deliver CDP (trusted) mouse/keyboard input to a hidden tab — it is silently dropped, while the call
// still "succeeds". Agent tabs open in the BACKGROUND by default, so every input path checks this first and falls back
// to DOM-level events in the page (isTrusted=false), saying so in its result.
async function tabHidden(tabId) {
  try { const [r] = await chrome.scripting.executeScript({ target: { tabId }, func: () => document.visibilityState }); return r?.result === 'hidden'; }
  catch { return false; }
}
const BG_NOTE = ' (background tab: Chrome drops real input to hidden tabs, so DOM events were used — isTrusted=false. If the site ignores them, ask the user before using tab_activate, which brings the tab to the front for real input.)';
const bgRefuse = (what) => new Error(`this tab is in the background and Chrome does not deliver real ${what} to hidden tabs (it would silently do nothing). Use click/hover/press_key (they fall back to DOM events), or, with the user's OK, tab_activate the tab first if a real ${what} is required.`);
// Chrome also cannot SHOW alert/confirm/prompt in a hidden tab: it answers them Cancel at once, so the page silently
// gets "no" and the agent never learns a dialog appeared. While a tab is hidden we watch these calls in the page's own
// world: each is recorded and answered by the tab's dialog policy (default manual → Cancel, the same as Chrome), and
// the next action result reports it. When the tab is visible the calls pass straight through to the normal handling.
async function bgDialogs(tabId, op) {
  const s = S(tabId); s.bgArmed = true;
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', args: [op, s.dialogPolicy || 'manual', s.dialogPromptText || ''],
    func: (op, policy, promptText) => {
      const K = Symbol.for('agent-bridge.bg-dialogs');
      let st = window[K];
      if (!st) {
        st = { log: [], policy, promptText, orig: { alert: window.alert, confirm: window.confirm, prompt: window.prompt } };
        Object.defineProperty(window, K, { value: st });
        const hid = () => document.visibilityState === 'hidden';
        window.alert = function (m) { if (!hid()) return st.orig.alert.call(window, m); st.log.push({ type: 'alert', message: String(m ?? ''), answered: 'OK' }); };
        window.confirm = function (m) { if (!hid()) return st.orig.confirm.call(window, m); const ok = st.policy === 'accept'; st.log.push({ type: 'confirm', message: String(m ?? ''), answered: ok ? 'OK' : 'Cancel' }); return ok; };
        window.prompt = function (m, d) { if (!hid()) return st.orig.prompt.call(window, m, d); const ok = st.policy === 'accept'; const v = ok ? (st.promptText || d || '') : null; st.log.push({ type: 'prompt', message: String(m ?? ''), answered: ok ? JSON.stringify(v) : 'Cancel' }); return v; };
      }
      st.policy = policy; st.promptText = promptText;
      return op === 'take' ? st.log.splice(0) : [];
    } });
  return r?.result || [];
}
const bgDialogNote = (list, policy) => list.map(d => `\n⚠ The page opened ${d.type}("${d.message.slice(0, 200)}") while the tab was in the background. Chrome cannot show dialogs in background tabs, so it was answered ${d.answered}${policy && policy !== 'manual' ? ' (by the dialog policy)' : d.type === 'alert' ? '' : '. If OK is what you want, set dialog_policy mode=accept for this tab and repeat the action, or (with the user\'s OK) tab_activate it and use handle_dialog.'}`).join('');
// Wait until the page's DOM has been quiet for quietMs (SPAs keep rendering after load / after a click), up to maxMs.
// The loop runs here, not in the page: timers in a hidden tab are throttled hard.
async function settleDom(tab, quietMs = 500, maxMs = 4000) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    let age = 0; try { age = await inPage(tab, 'domAge'); } catch { return; }
    if (age >= quietMs) return;
    await sleep(150);
  }
}
async function mouseAt(tabId, x, y, { clicks = 1, button = 'left', modifiers = 0, human = false } = {}) {
  await dbg(tabId);
  return withDialogGuard(tabId, async () => {
    if (human) await humanMoveTo(tabId, x, y, modifiers);
    else { await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers }); lastMouse = { x, y }; }
    for (let i = 1; i <= clicks; i++) {
      await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: i, modifiers });
      if (human) await sleep(40 + Math.random() * 80);
      await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: i, modifiers });
      if (human && i < clicks) await sleep(70 + Math.random() * 90);
    }
  });
}
// Coordinates of a target in top-level viewport space (handles first-level iframes).
async function targetPoint(tab, a) {
  const p = await inPage(tab, 'point', tgt(a), a.frameId);
  if (a.frameId) {
    const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
    const f = frames.find(fr => fr.frameId === a.frameId);
    if (!f || f.parentFrameId !== 0) return { ...p, untrustedOnly: true };
    const off = await inPage(tab, 'iframeRect', { url: f.url });
    if (!off) return { ...p, untrustedOnly: true };
    return { ...p, x: p.x + off.x, y: p.y + off.y };
  }
  return p;
}
const MODS = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 };
const modMask = (list = []) => list.reduce((m, k) => m | (MODS[String(k).toLowerCase()] || 0), 0);
async function clickTarget(tab, a) {
  const p = await targetPoint(tab, a);
  if (p.untrustedOnly) { await inPage(tab, 'jsClick', { ...tgt(a), double: a.double }, a.frameId); return { note: ' (nested frame: used DOM click, isTrusted=false)' }; }
  if (p.hidden) {
    if ((a.button && a.button !== 'left') || (a.modifiers && a.modifiers.length)) throw bgRefuse(a.button && a.button !== 'left' ? a.button + '-click' : 'modified click');
    await bgDialogs(tab.id, 'arm').catch(() => {});
    await inPage(tab, 'jsClick', { ...tgt(a), double: a.double }, a.frameId);
    return { note: BG_NOTE };
  }
  // No trustworthy point lands on the element itself — an overlay sits on top, or the box is zero-size/a wrapper.
  // For a plain left click, dispatch it on the element so its own handler fires, instead of clicking the overlay.
  if (p.covered && !a.double && (a.button || 'left') === 'left' && !(a.modifiers && a.modifiers.length)) {
    await dbg(tab.id); await unlessDialog(tab.id, inPage(tab, 'jsClick', tgt(a), a.frameId));
    return { dialog: openDialog(tab.id), note: ` (DOM click on the element: a real click was blocked by ${p.covered})` };
  }
  const d = await mouseAt(tab.id, p.x, p.y, { clicks: a.double ? 2 : 1, button: a.button || 'left', modifiers: modMask(a.modifiers), human: a.human });
  return { dialog: d, covered: p.covered };
}

const KEYS = { Enter: [13, '\r'], Tab: [9], Escape: [27], Backspace: [8], Delete: [46], Insert: [45], ArrowUp: [38], ArrowDown: [40], ArrowLeft: [37], ArrowRight: [39],
  Home: [36], End: [35], PageUp: [33], PageDown: [34], Space: [32, ' '], CapsLock: [20], ContextMenu: [93],
  F1: [112], F2: [113], F3: [114], F4: [115], F5: [116], F6: [117], F7: [118], F8: [119], F9: [120], F10: [121], F11: [122], F12: [123] };
const EDIT_CMDS = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo', y: 'redo' };
async function pressKey(tabId, combo, repeat = 1) {
  const parts = combo.split('+'); const key = parts.pop() || '+'; const mod = modMask(parts);
  if (parts.some(m => !MODS[m.toLowerCase()])) throw new Error(`unknown modifier in ${combo}`);
  let code, text = '', k = key;
  if (KEYS[key]) { [code, text = ''] = KEYS[key]; if (key === 'Space') k = ' '; }
  else if (key.length === 1) { code = key.toUpperCase().charCodeAt(0); text = mod & 8 ? key.toUpperCase() : key; }
  else throw new Error(`unknown key ${key}. Use names like Enter, Tab, Escape, ArrowDown, F5, or a single character`);
  const commands = (mod & 2) && EDIT_CMDS[key.toLowerCase()] ? [EDIT_CMDS[key.toLowerCase()]] : undefined;
  if (mod & 7) text = '';
  if (await tabHidden(tabId)) {
    await bgDialogs(tabId, 'arm').catch(() => {});
    const r = await inPage(await chrome.tabs.get(tabId), 'jsKey', { key, mods: mod, repeat });
    return { background: true, note: `${BG_NOTE}${r.done.length ? ` → ${r.done.join(', ')}` : ''}` };
  }
  await dbg(tabId);
  const base = { key: k, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, modifiers: mod };
  return withDialogGuard(tabId, async () => {
    for (let i = 0; i < repeat; i++) {
      await cdp(tabId, 'Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text, unmodifiedText: text } : {}), ...(commands ? { commands } : {}) });
      await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    }
  });
}
async function typeText(tabId, text, slowly = false, delayMs = 30) {
  await dbg(tabId);
  if (!slowly) return cdp(tabId, 'Input.insertText', { text });
  if (await tabHidden(tabId)) {   // per-key events are dropped in hidden tabs; insertText still gets through
    for (const ch of text) { if (ch === '\n') await pressKey(tabId, 'Enter'); else await cdp(tabId, 'Input.insertText', { text: ch }); if (delayMs) await sleep(delayMs); }
    return;
  }
  for (const ch of text) {
    if (ch === '\n') { await pressKey(tabId, 'Enter'); continue; }
    const code = ch.toUpperCase().charCodeAt(0);
    await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, unmodifiedText: ch, windowsVirtualKeyCode: code });
    await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: ch, windowsVirtualKeyCode: code });
    if (delayMs) await sleep(delayMs);
  }
}
async function objectIdFor(tab, a) {
  const nonce = crypto.randomUUID();
  await inPage(tab, 'mark', { ...tgt(a), nonce });
  const expr = `(function(n){const f=r=>{const e=r.querySelector('[data-agent-pick="'+n+'"]');if(e)return e;for(const x of r.querySelectorAll('*'))if(x.shadowRoot){const y=f(x.shadowRoot);if(y)return y}return null};const e=f(document);if(e)e.removeAttribute('data-agent-pick');return e})(${JSON.stringify(nonce)})`;
  const r = await cdp(tab.id, 'Runtime.evaluate', { expression: expr, returnByValue: false });
  if (!r.result?.objectId) throw new Error('could not locate element for CDP');
  return r.result.objectId;
}
function waitLoadOrSettle(tabId, ms = 400) { return sleep(ms).then(async () => { const t = await chrome.tabs.get(tabId).catch(() => null); if (t?.status === 'loading') await waitLoad(tabId, 20000); }); }
// While a dialog is open the page is frozen and every script in it waits for the answer: never wait for those.
const openDialog = (id) => TABSTATE.get(id)?.dialog || null;
async function unlessDialog(id, p) {
  let t; const seen = new Promise(r => { t = setInterval(() => { if (openDialog(id)) r(undefined); }, 100); });
  p.catch(() => {}); try { return await Promise.race([p, seen]); } finally { clearInterval(t); }
}
async function afterAction(tab, extra = '') {
  const had = openDialog(tab.id); if (had) return extra;   // the caller reports it
  await unlessDialog(tab.id, sleep(250).then(() => settleDom(tab, 400, 3000)).catch(() => {}));
  if (openDialog(tab.id)) return extra + dialogNote(openDialog(tab.id));
  if (S(tab.id).bgArmed) { const dl = (await unlessDialog(tab.id, bgDialogs(tab.id, 'take').catch(() => []))) || []; if (dl.length) extra += bgDialogNote(dl, S(tab.id).dialogPolicy); }
  const t = await chrome.tabs.get(tab.id).catch(() => null);
  if (t?.status === 'loading') { await waitLoad(tab.id, 20000); const t2 = await chrome.tabs.get(tab.id); return `${extra}\n(page navigated → ${t2.url}; take a new snapshot)`; }
  if (t && t.url !== tab.url) return `${extra}\n(URL changed → ${t.url})`;
  return extra;
}

// ---------- downloads tracking ----------
const agentDownloads = new Set();
chrome.downloads?.onCreated.addListener(async (d) => {
  try {
    const origins = new Set((await agentTabs()).map(t => { try { return new URL(t.url).origin; } catch { return ''; } }));
    const o = (u) => { try { return new URL(u).origin; } catch { return ''; } };
    if (origins.has(o(d.referrer || '')) || origins.has(o(d.url))) agentDownloads.add(d.id);
  } catch {}
});
function waitDownload(id, timeout = 120000) {
  return new Promise((resolve) => {
    const done = async () => { chrome.downloads.onChanged.removeListener(l); clearTimeout(t); const [it] = await chrome.downloads.search({ id }); resolve(it); };
    const l = (d) => { if (d.id === id && d.state && d.state.current !== 'in_progress') done(); };
    chrome.downloads.onChanged.addListener(l);
    const t = setTimeout(done, timeout);
    chrome.downloads.search({ id }).then(([it]) => { if (it && it.state !== 'in_progress') done(); });
  });
}
const dlInfo = (d) => d && ({ downloadId: d.id, state: d.state, path: d.filename, url: d.finalUrl || d.url, bytes: d.fileSize || d.totalBytes, mime: d.mime, error: d.error, danger: d.danger !== 'safe' ? d.danger : undefined });

const DEVICES = {
  'iphone-15': { width: 393, height: 852, deviceScaleFactor: 3, mobile: true, touch: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' },
  'pixel-8': { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true, touch: true, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36' },
  'ipad': { width: 820, height: 1180, deviceScaleFactor: 2, mobile: true, touch: true, userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' },
  'laptop': { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false },
  'desktop-hd': { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false },
};
const NETWORK = { offline: { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 },
  'slow-3g': { offline: false, latency: 400, downloadThroughput: 50000, uploadThroughput: 50000 },
  'fast-3g': { offline: false, latency: 150, downloadThroughput: 200000, uploadThroughput: 90000 },
  '4g': { offline: false, latency: 40, downloadThroughput: 1500000, uploadThroughput: 750000 },
  none: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 } };

const fmt = (v) => typeof v === 'string' ? v : JSON.stringify(v, null, 1);
const trunc = (s, n) => s.length > n ? s.slice(0, n) + `\n…(truncated, ${s.length} chars total)` : s;
const sameSite = (a, b) => a === b || a.endsWith('.' + b) || b.endsWith('.' + a);

// =====================================================================
// Handlers
// =====================================================================
const HANDLERS = {
  async tor_check() {
    // Asked from the extension itself (no page scripting), so Tor Browser's restricted-site protection stays on.
    const r = await fetch('https://check.torproject.org/api/ip', { credentials: 'omit', cache: 'no-store' });
    const j = await r.json();
    return { usingTor: !!j.IsTor, exitIp: j.IP, checkedVia: 'https://check.torproject.org/api/ip' };
  },
  // ----- meta -----
  async profile_info() {
    const wins = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
    const focused = wins.find(w => w.focused) || wins[0]; const act = focused?.tabs.find(t => t.active);
    return { label: (await cfg()).label || '', version: chrome.runtime.getManifest().version, windows: wins.length, tabs: wins.reduce((n, w) => n + w.tabs.length, 0),
      focused: !!wins.find(w => w.focused), activeTab: act ? `${act.title} (${(act.url || '').slice(0, 80)})` : '', agentTabs: (await agentTabs()).length };
  },
  async self_update() {
    const r = await chrome.runtime.requestUpdateCheck();
    const status = r?.status || r;
    if (status === 'update_available') setTimeout(() => chrome.runtime.reload(), 500);
    return { status, version: chrome.runtime.getManifest().version };
  },

  // ----- tabs & windows -----
  async tabs_list() {
    const ts = await agentTabs();
    return { allowAllTabs: (await cfg()).allowAllTabs, tabs: ts.map(tabInfo), note: ts.length ? undefined : 'No agent tabs yet: use tab_new.' };
  },
  async tab_new({ url, background = true }) {   // default: open silently in the Agent group — do NOT steal the user's focus/active tab
    let win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
    let tab;
    if (!win) { win = await chrome.windows.create({ url: url || 'about:blank', focused: !background }); tab = win.tabs[0]; }
    else tab = await chrome.tabs.create({ windowId: win.id, url: url || 'about:blank', active: !background });
    await addToAgentGroup(tab); lastTabId = tab.id;
    if (url) await waitLoad(tab.id);
    return tabInfo(await chrome.tabs.get(tab.id));
  },
  async tab_close({ tabId }) { const t = await resolveTab(tabId); await chrome.tabs.remove(t.id); return `closed ${t.id}`; },
  async tab_activate({ tabId }) {
    const t = await resolveTab(tabId);
    await chrome.tabs.update(t.id, { active: true }); await chrome.windows.update(t.windowId, { focused: true });
    return tabInfo(await chrome.tabs.get(t.id));
  },
  async tab_duplicate({ tabId }) { const t = await resolveTab(tabId); const d = await chrome.tabs.duplicate(t.id); await addToAgentGroup(d); await waitLoad(d.id); return tabInfo(await chrome.tabs.get(d.id)); },
  async windows_list() {
    const wins = await chrome.windows.getAll({ populate: true });
    const allowed = new Set((await agentTabs()).map(t => t.id));
    return wins.map(w => ({ windowId: w.id, focused: w.focused, state: w.state, size: `${w.width}x${w.height}`, incognito: w.incognito, tabs: w.tabs.length, agentTabs: w.tabs.filter(t => allowed.has(t.id)).map(t => t.id) }));
  },
  async window_resize({ tabId, width, height, state }) {
    const t = await resolveTab(tabId);
    await chrome.windows.update(t.windowId, state ? { state } : { state: 'normal', width, height });
    const w = await chrome.windows.get(t.windowId); return { windowId: w.id, size: `${w.width}x${w.height}`, state: w.state };
  },

  // ----- navigation -----
  async navigate({ tabId, url, waitUntil = 'load', timeoutMs = 30000 }) {
    const t = await resolveTab(tabId);
    if (!/^(https?|file|about|data|view-source):/i.test(url)) url = 'https://' + url;
    const p = waitLoad(t.id, timeoutMs); await chrome.tabs.update(t.id, { url });
    if (waitUntil !== 'none') await p;
    if (waitUntil === 'networkidle') await HANDLERS.wait_for({ tabId: t.id, networkIdleMs: 500, timeoutMs });
    return tabInfo(await chrome.tabs.get(t.id));
  },
  async history({ tabId, action, bypassCache = false }) {
    const t = await resolveTab(tabId); const p = waitLoad(t.id, 20000);
    if (action === 'back') await chrome.tabs.goBack(t.id); else if (action === 'forward') await chrome.tabs.goForward(t.id); else await chrome.tabs.reload(t.id, { bypassCache });
    await p; return tabInfo(await chrome.tabs.get(t.id));
  },

  // ----- reading -----
  async snapshot({ tabId, frameId, maxChars = 25000, includeText = false, viewportOnly = false }) {
    const t = await resolveTab(tabId); const s = await inPage(t, 'snapshot', { maxChars, includeText, viewportOnly }, frameId);
    const st = TABSTATE.get(t.id);
    return `tabId: ${t.id}${frameId ? ` frameId: ${frameId}` : ''}\nURL: ${s.url}\nTitle: ${s.title}\nViewport: ${s.viewport}  Scroll: ${s.scroll}px${st?.dialog ? dialogNote(st.dialog) : ''}\n\n${s.text || '(no interactive elements found)'}`;
  },
  async find({ tabId, frameId, text, selector, role, exact, limit }) { const t = await resolveTab(tabId); return inPage(t, 'find', { text, selector, role, exact, limit }, frameId); },
  async element_info(a) { const t = await resolveTab(a.tabId); return inPage(t, 'info', tgt(a), a.frameId); },
  async get_text(a) { const t = await resolveTab(a.tabId); const s = await inPage(t, 'text', { ...tgt(a), maxChars: a.maxChars }, a.frameId); return `URL: ${s.url}\nTitle: ${s.title}\n\n${s.text}`; },
  async get_html(a) { const t = await resolveTab(a.tabId); const s = await inPage(t, 'html', { ...tgt(a), inner: a.inner, maxChars: a.maxChars }, a.frameId); return trunc(s.html, a.maxChars || 50000); },
  async get_markdown(a) { const t = await resolveTab(a.tabId); const s = await inPage(t, 'markdown', { maxChars: a.maxChars }, a.frameId); return `URL: ${s.url}\nTitle: ${s.title}\n\n${s.markdown}`; },
  async get_links(a) { const t = await resolveTab(a.tabId); return inPage(t, 'links', { filter: a.filter, limit: a.limit }, a.frameId); },
  async captcha_status(a) { const t = await resolveTab(a.tabId); const r = await inPage(t, 'captcha', {}, a.frameId); return r.summary + (r.present ? '\n' + JSON.stringify(r.providers) : ''); },
  async extract_tables(a) { const t = await resolveTab(a.tabId); return inPage(t, 'tables', { ...tgt(a), limit: a.limit, maxRows: a.maxRows }, a.frameId); },
  async page_info({ tabId, frameId }) {
    const t = await resolveTab(tabId); const st = TABSTATE.get(t.id);
    if (st?.dialog) return { tabId: t.id, url: t.url, title: t.title, pendingDialog: st.dialog, note: 'call handle_dialog to continue' };
    const i = await inPage(t, 'pageInfo', {}, frameId);
    return { tabId: t.id, ...i, debuggerAttached: attached.has(t.id), pendingDialog: st?.dialog || null, dialogPolicy: st?.dialogPolicy || 'manual', routes: st?.routes.length || 0 };
  },
  async frames_list({ tabId }) {
    const t = await resolveTab(tabId);
    return (await chrome.webNavigation.getAllFrames({ tabId: t.id })).map(f => ({ frameId: f.frameId, parentFrameId: f.parentFrameId, url: f.url }));
  },
  async accessibility_tree({ tabId, maxChars = 30000, interestingOnly = true }) {
    const t = await resolveTab(tabId); await dbg(t.id);
    const { nodes } = await cdp(t.id, 'Accessibility.getFullAXTree');
    const byId = new Map(nodes.map(n => [n.nodeId, n])); const out = []; let len = 0;
    const skip = (n) => n.ignored || (interestingOnly && ['generic', 'none', 'InlineTextBox', 'LineBreak'].includes(n.role?.value) && !n.name?.value);
    const walk = (n, depth) => {
      if (len > maxChars) return;
      const show = !skip(n);
      if (show) { const props = (n.properties || []).filter(p => ['checked', 'expanded', 'selected', 'disabled', 'required', 'focused', 'level'].includes(p.name) && p.value?.value !== false).map(p => `${p.name}=${p.value?.value}`).join(' ');
        const line = `${'  '.repeat(depth)}${n.role?.value || '?'} "${(n.name?.value || '').slice(0, 100)}"${n.value?.value ? ` value="${String(n.value.value).slice(0, 60)}"` : ''}${props ? ' ' + props : ''}`; out.push(line); len += line.length; }
      for (const c of n.childIds || []) { const ch = byId.get(c); if (ch) walk(ch, show ? depth + 1 : depth); }
    };
    if (nodes[0]) walk(nodes[0], 0);
    return trunc(out.join('\n'), maxChars);
  },

  // ----- interaction -----
  async click(a) {
    const t = await resolveTab(a.tabId); const r = await clickTarget(t, a);
    let msg = `clicked ${a.ref !== undefined ? `[${a.ref}]` : a.selector || `"${a.label}"`}${r.note || ''}`;
    if (r.covered) msg += `\n(note: point was covered by ${r.covered}; if nothing happened, close that overlay first)`;
    return (await afterAction(t, msg)) + dialogNote(r.dialog);
  },
  async click_xy({ tabId, x, y, double, button, modifiers, human }) {
    const t = await resolveTab(tabId);
    if (await tabHidden(t.id)) {
      if ((button && button !== 'left') || (modifiers && modifiers.length)) throw bgRefuse('right/modified click');
      await bgDialogs(t.id, 'arm').catch(() => {});
      const r = await inPage(t, 'jsClickAt', { x, y, double });
      return afterAction(t, `clicked ${x},${y} (${r.tag.toLowerCase()})${BG_NOTE}`);
    }
    const d = await mouseAt(t.id, x, y, { clicks: double ? 2 : 1, button: button || 'left', modifiers: modMask(modifiers), human });
    return (await afterAction(t, `clicked ${x},${y}`)) + dialogNote(d);
  },
  async hover(a) {
    const t = await resolveTab(a.tabId); const p = await targetPoint(t, a);
    if (p.hidden) { const r = await inPage(t, 'jsHover', tgt(a), a.frameId); return `hovering at ${Math.round(r.x)},${Math.round(r.y)}${BG_NOTE}`; }
    await dbg(t.id);
    if (a.human) await humanMoveTo(t.id, p.x, p.y);
    else { await cdp(t.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y }); lastMouse = { x: p.x, y: p.y }; }
    return `hovering at ${Math.round(p.x)},${Math.round(p.y)}`;
  },
  async mouse({ tabId, action, x, y, button = 'left', deltaX = 0, deltaY = 0, modifiers, human }) {
    const t = await resolveTab(tabId); if (await tabHidden(t.id)) throw bgRefuse('mouse input'); await dbg(t.id); const mod = modMask(modifiers);
    if (action === 'wheel') await cdp(t.id, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX, deltaY, modifiers: mod });
    else if (action === 'move') { if (human) await humanMoveTo(t.id, x, y, mod); else { await cdp(t.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers: mod }); lastMouse = { x, y }; } }
    else if (action === 'down' || action === 'up') await cdp(t.id, 'Input.dispatchMouseEvent', { type: action === 'down' ? 'mousePressed' : 'mouseReleased', x, y, button, clickCount: 1, modifiers: mod });
    else throw new Error('action must be move|down|up|wheel');
    return `mouse ${action} at ${x},${y}`;
  },
  async drag(a) {
    const t = await resolveTab(a.tabId); if (await tabHidden(t.id)) throw bgRefuse('mouse drag'); await dbg(t.id);
    const from = await targetPoint(t, a.from || {});
    const to = a.to ? await targetPoint(t, a.to) : { x: a.toX, y: a.toY };
    if (to.x === undefined) throw new Error('give "to" target or toX/toY');
    const s = S(t.id); let data = null;
    await cdp(t.id, 'Input.setInterceptDrags', { enabled: true });
    const dp = new Promise(r => { s.dragWaiter = r; });
    try {
      await cdp(t.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y });
      await cdp(t.id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', clickCount: 1 });
      const steps = a.steps || 12;
      for (let i = 1; i <= steps; i++) {
        const x = from.x + (to.x - from.x) * i / steps, y = from.y + (to.y - from.y) * i / steps;
        await cdp(t.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
        if (!data) data = await Promise.race([dp, sleep(20).then(() => null)]);
      }
      if (data) for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp(t.id, 'Input.dispatchDragEvent', { type, x: to.x, y: to.y, data });
      await cdp(t.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', clickCount: 1 });
    } finally { s.dragWaiter = null; await cdpTry(t.id, 'Input.setInterceptDrags', { enabled: false }); }
    return `dragged ${data ? '(HTML5 drag-and-drop)' : '(mouse drag)'} from ${Math.round(from.x)},${Math.round(from.y)} to ${Math.round(to.x)},${Math.round(to.y)}`;
  },
  async type(a) {
    const t = await resolveTab(a.tabId); const clear = a.clear !== false; const content = String(a.text ?? '');
    if (hasTarget(a)) {
      const f = await inPage(t, 'focus', { ...tgt(a), select: clear }, a.frameId);
      if (f.type === 'file') throw new Error('this is a file input: use file_upload');
      if (clear) await pressKey(t.id, 'Backspace');
    }
    await typeText(t.id, content, a.slowly, a.delayMs);
    let d = null; if (a.submit) d = await pressKey(t.id, 'Enter');
    const bg = d && d.background ? d.note : ''; if (bg) d = null;
    return (await afterAction(t, `typed ${JSON.stringify(content.length > 40 ? content.slice(0, 40) + '…' : content)}${a.submit ? ' + Enter' : ''}${bg}`)) + dialogNote(d);
  },
  async keyboard_type({ tabId, text, slowly, delayMs }) { const t = await resolveTab(tabId); await typeText(t.id, text, slowly, delayMs); return `typed ${text.length} chars into focused element`; },
  async press_key({ tabId, key, repeat = 1 }) { const t = await resolveTab(tabId); let d = await pressKey(t.id, key, repeat); const bg = d && d.background ? d.note : ''; if (bg) d = null; return (await afterAction(t, `pressed ${key}${repeat > 1 ? ` x${repeat}` : ''}${bg}`)) + dialogNote(d); },
  async settle({ tabId, quietMs, maxMs }) { const t = await resolveTab(tabId); const t0 = Date.now(); await settleDom(t, quietMs || 500, Math.min(maxMs || 5000, 15000)); return { ms: Date.now() - t0 }; },
  async select_option(a) {
    const t = await resolveTab(a.tabId);
    const r = await inPage(t, 'select', { ...tgt(a), value: a.value, values: a.values }, a.frameId);
    if (!r.custom) return `selected ${r.selected.map(s => `"${s}"`).join(', ')}`;
    const wants = (a.values && a.values.length ? a.values : [a.value]).filter(v => v != null).map(String);
    if (!wants.length) throw new Error('value: give the option text to pick');
    const out = [];
    for (const w of wants) out.push(await pickCustomOption(t, a, w));
    return out.join('\n');
  },
  async set_checked(a) {
    const t = await resolveTab(a.tabId); const want = a.checked !== false;
    const s = await inPage(t, 'state', tgt(a), a.frameId);
    if (!!s.checked === want) return `already ${want ? 'checked' : 'unchecked'}`;
    await clickTarget(t, a);
    const s2 = await inPage(t, 'state', tgt(a), a.frameId);
    return !!s2.checked === want ? `${want ? 'checked' : 'unchecked'}` : `clicked, but state is still ${s2.checked ? 'checked' : 'unchecked'} (custom widget? try click on its label)`;
  },
  async focus(a) { const t = await resolveTab(a.tabId); const r = await inPage(t, 'focus', tgt(a), a.frameId); return `focused ${r.tag.toLowerCase()} (${r.focused ? 'ok' : 'focus did not stick'})`; },
  async scroll(a) {
    const t = await resolveTab(a.tabId);
    if (hasTarget(a)) { await inPage(t, 'scrollInto', { ...tgt(a), block: a.block }, a.frameId); return 'scrolled element into view'; }
    const r = await inPage(t, 'scrollBy', { dx: a.dx, dy: a.dy, to: a.to }, a.frameId); return `scrollY=${r.scrollY} of ${r.max}`;
  },
  async fill_form({ tabId, frameId, fields = [], submit }) {
    const t = await resolveTab(tabId); const out = [];
    for (const f of fields) {
      const a = { tabId: t.id, frameId, ref: f.ref, selector: f.selector, label: f.label };
      try {
        const info = await inPage(t, 'info', tgt(a), frameId);
        if (info.tag === 'select') out.push(await HANDLERS.select_option({ ...a, value: f.value, values: f.values }));
        else if (['checkbox', 'radio'].includes(info.type) || ['checkbox', 'radio', 'switch'].includes(info.role)) out.push(await HANDLERS.set_checked({ ...a, checked: f.value === undefined ? true : [true, 'true', 'on', 'yes', 1, '1'].includes(f.value) }));
        else if (info.type === 'file') out.push(await HANDLERS.file_upload({ ...a, files: [].concat(f.value) }));
        else out.push((await HANDLERS.type({ ...a, text: String(f.value ?? ''), clear: true })).split('\n')[0]);
      } catch (e) { out.push(`✗ ${f.ref ?? f.selector ?? f.label}: ${e.message}`); }
    }
    if (submit) out.push(await HANDLERS.click({ tabId: t.id, frameId, ...(typeof submit === 'object' ? submit : { label: String(submit) }) }));
    return out.join('\n');
  },
  async file_upload(a) {
    const t = await resolveTab(a.tabId); await dbg(t.id);
    if (!a.files?.length) throw new Error('files: give at least one absolute path');
    let info;
    try { info = await inPage(t, 'point', tgt(a), a.frameId); }
    catch (e) {
      if (a.frameId || !/type\s*=\s*["']?file/i.test(a.selector || '')) throw e;
      const { root } = await cdp(t.id, 'DOM.getDocument', { depth: -1, pierce: true });
      const found = [];
      (function walk(n) {
        const at = n.attributes || [];
        if (n.nodeName === 'INPUT' && at.some((k, i) => i % 2 === 0 && k === 'type' && String(at[i + 1]).toLowerCase() === 'file')) found.push(n.backendNodeId);
        for (const c of [...(n.children || []), ...(n.shadowRoots || []), ...(n.contentDocument ? [n.contentDocument] : [])]) walk(c);
      })(root);
      if (found.length !== 1) throw new Error(found.length ? `${e.message} (${found.length} file inputs are hidden in frames/shadow DOM: click the upload button by ref instead)` : `${e.message}: no file input on the page yet; call file_upload on the upload button or dropzone instead`);
      await cdp(t.id, 'DOM.setFileInputFiles', { files: a.files, backendNodeId: found[0] });
      return `attached ${a.files.length} file(s) to a file input found in a frame/shadow DOM`;
    }
    const s = S(t.id);
    if (info.tag === 'INPUT' && info.type === 'file' && !a.frameId) {
      const objectId = await objectIdFor(t, a);
      await cdp(t.id, 'DOM.getDocument', { depth: 0 });
      await cdp(t.id, 'DOM.setFileInputFiles', { files: a.files, objectId });
      return `attached ${a.files.length} file(s) to file input: ${a.files.map(f => f.split('/').pop()).join(', ')}`;
    }
    // A button / dropzone that opens a file chooser: intercept the chooser.
    await cdp(t.id, 'Page.setInterceptFileChooserDialog', { enabled: true });
    try {
      const fp = new Promise(r => { s.fileChooserWaiter = r; });
      await clickTarget(t, a);
      const ev = await Promise.race([fp, sleep(a.timeoutMs || 6000).then(() => null)]);
      if (!ev) throw new Error('clicking that element did not open a file chooser. Target the <input type=file> (find with selector "input[type=file]") or the button that opens the picker.');
      if (ev.mode === 'selectSingle' && a.files.length > 1) throw new Error('this chooser accepts only one file');
      await cdp(t.id, 'DOM.getDocument', { depth: 0 });
      await cdp(t.id, 'DOM.setFileInputFiles', { files: a.files, backendNodeId: ev.backendNodeId });
      return `attached ${a.files.length} file(s) via file chooser: ${a.files.map(f => f.split('/').pop()).join(', ')}`;
    } finally { s.fileChooserWaiter = null; await cdpTry(t.id, 'Page.setInterceptFileChooserDialog', { enabled: false }); }
  },
  async highlight(a) { const t = await resolveTab(a.tabId); await inPage(t, 'highlight', { ...tgt(a), ms: a.ms }, a.frameId); return 'highlighted'; },

  // ----- dialogs -----
  async handle_dialog({ tabId, accept = true, promptText }) {
    const t = await resolveTab(tabId); await dbg(t.id); const s = S(t.id);
    if (!s.dialog) return 'no dialog is open';
    const d = s.dialog; await cdp(t.id, 'Page.handleJavaScriptDialog', { accept, promptText }); s.dialog = null;
    return `${accept ? 'accepted' : 'dismissed'} ${d.type}: "${d.message}"`;
  },
  async dialog_policy({ tabId, mode = 'manual', promptText }) {
    const t = await resolveTab(tabId); await dbg(t.id); const s = S(t.id);
    if (!['manual', 'accept', 'dismiss'].includes(mode)) throw new Error('mode: manual|accept|dismiss');
    s.dialogPolicy = mode; s.dialogPromptText = promptText; return `dialog policy for tab ${t.id}: ${mode}`;
  },

  // ----- waiting -----
  async wait_for({ tabId, frameId, text, textGone, selector, selectorGone, urlContains, networkIdleMs, timeoutMs = 30000 }) {
    const t = await resolveTab(tabId); const end = Date.now() + timeoutMs;
    if (networkIdleMs) await dbg(t.id);
    const needPage = text || textGone || selector || selectorGone || urlContains;
    while (Date.now() < end) {
      let ok = true;
      if (needPage) { try { ok = await inPage(t, 'check', { text, textGone, selector, selectorGone, urlContains }, frameId); } catch { ok = false; } }
      if (ok && networkIdleMs) { const s = S(t.id); ok = s.inflight.size === 0 && Date.now() - s.lastNet >= networkIdleMs; }
      if (ok) return 'condition met';
      await sleep(250);
    }
    throw new Error(`timed out after ${timeoutMs}ms waiting for ${JSON.stringify({ text, textGone, selector, selectorGone, urlContains })}; the page may use different wording: take a snapshot instead of waiting again`);
  },
  async wait({ ms = 1000 }) { await sleep(Math.min(ms, 60000)); return `waited ${ms}ms`; },

  // ----- scripting -----
  async evaluate(a) {
    const t = await resolveTab(a.tabId); await dbg(t.id);
    let r;
    if (hasTarget(a)) {
      const objectId = await objectIdFor(t, a);
      const fn = a.function || `(el) => (${a.expression || 'el.outerHTML'})`;
      r = await cdp(t.id, 'Runtime.callFunctionOn', { objectId, functionDeclaration: `function(){ return (${fn})(this); }`, returnByValue: true, awaitPromise: true, userGesture: true });
    } else {
      const expression = a.function ? `(${a.function})()` : a.expression;
      if (!expression) throw new Error('give expression or function');
      r = await cdp(t.id, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true, replMode: true });
    }
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    const v = r.result.value === undefined ? r.result.description ?? r.result.type : r.result.value;
    return trunc(fmt(v ?? null), a.maxChars || 30000);
  },

  // ----- capture -----
  async screenshot(a) {
    const t = await resolveTab(a.tabId);
    // NOTE: do NOT activate the tab. CDP Page.captureScreenshot grabs the renderer surface directly and works on a
    // BACKGROUND tab, so there is no need to steal the user's focus / switch their active tab just to screenshot.
    await dbg(t.id);
    const format = a.format === 'jpeg' ? 'jpeg' : 'png';
    const params = { format, ...(format === 'jpeg' ? { quality: a.quality || 80 } : {}) };
    if (hasTarget(a)) {
      const i = await inPage(t, 'info', tgt(a)); await inPage(t, 'scrollInto', tgt(a)); const i2 = await inPage(t, 'info', tgt(a));
      const r = i2.rect; params.clip = { x: r.x + r.scrollX, y: r.y + r.scrollY, width: Math.max(1, r.width), height: Math.max(1, r.height), scale: 1 }; params.captureBeyondViewport = true; void i;
    } else if (a.fullPage) {
      const m = await cdp(t.id, 'Page.getLayoutMetrics'); const cs = m.cssContentSize || m.contentSize;
      params.captureBeyondViewport = true; params.clip = { x: 0, y: 0, width: Math.ceil(cs.width), height: Math.min(Math.ceil(cs.height), 16000), scale: 1 };
    }
    const r = await cdp(t.id, 'Page.captureScreenshot', params);
    return { __image: true, data: r.data, mimeType: `image/${format}`, note: `tab ${t.id} ${t.url}` };
  },
  async save_pdf({ tabId, landscape = false, printBackground = true, scale = 1, pageRanges }) {
    const t = await resolveTab(tabId); await dbg(t.id);
    const r = await cdp(t.id, 'Page.printToPDF', { landscape, printBackground, scale, pageRanges, transferMode: 'ReturnAsBase64' });
    return { __file: true, data: r.data, mimeType: 'application/pdf', ext: 'pdf', note: `PDF of ${t.url}` };
  },
  async save_mhtml({ tabId }) {
    const t = await resolveTab(tabId); await dbg(t.id);
    const r = await cdp(t.id, 'Page.captureSnapshot', { format: 'mhtml' });
    return { __file: true, data: b64enc(r.data), mimeType: 'multipart/related', ext: 'mhtml', note: `MHTML archive of ${t.url}` };
  },

  // ----- console / network -----
  async console_messages({ tabId, level, pattern, clear, limit = 200 }) {
    const t = await resolveTab(tabId); await dbg(t.id); const s = S(t.id);
    let rows = s.console;
    if (level) rows = rows.filter(e => e.level === level || (level === 'error' && ['error', 'exception'].includes(e.level)));
    if (pattern) { const re = new RegExp(pattern, 'i'); rows = rows.filter(e => re.test(e.text)); }
    const res = rows.slice(-limit).map(e => `${e.t} [${e.level}] ${e.text}`).join('\n') || '(none captured yet: capture starts when the agent first attaches to the tab; reload to capture page-load logs)';
    if (clear) s.console.length = 0; return res;
  },
  async network_requests({ tabId, filter, method, status, type, clear, limit = 200 }) {
    const t = await resolveTab(tabId); await dbg(t.id); const s = S(t.id);
    let rows = [...s.net.values()];
    if (filter) rows = rows.filter(r => r.url.includes(filter));
    if (method) rows = rows.filter(r => r.method === method.toUpperCase());
    if (status) rows = rows.filter(r => String(r.status || '').startsWith(String(status)));
    if (type) rows = rows.filter(r => (r.type || '').toLowerCase() === type.toLowerCase());
    const res = rows.slice(-limit).map(r => `${r.requestId}  ${r.t} ${r.method} ${r.status ?? (r.failed ? 'FAILED ' + r.failed : '…')} ${r.type || ''} ${r.url.slice(0, 300)}`).join('\n')
      || '(none captured yet: capture starts when the agent first attaches; reload to capture page load)';
    if (clear) s.net.clear(); return res;
  },
  async network_request({ tabId, requestId, includeBody = true, maxChars = 30000 }) {
    const t = await resolveTab(tabId); await dbg(t.id); const r = S(t.id).net.get(requestId);
    if (!r) throw new Error(`unknown requestId ${requestId}`);
    const out = { ...r };
    if (r.hasPostData) out.postData = (await cdpTry(t.id, 'Network.getRequestPostData', { requestId }))?.postData;
    if (includeBody && r.status) {
      const b = await cdpTry(t.id, 'Network.getResponseBody', { requestId });
      if (b) out.responseBody = trunc(b.base64Encoded ? `(base64) ${b.body}` : b.body, maxChars); else out.responseBody = '(body not available: evicted, redirect, or still loading)';
    }
    return out;
  },
  async network_request_body({ tabId, requestId }) {
    const t = await resolveTab(tabId); await dbg(t.id);
    const r = await cdp(t.id, 'Network.getResponseBody', { requestId });
    return trunc(r.base64Encoded ? `(base64) ${r.body}` : r.body, 50000);
  },
  async websocket_messages({ tabId, filter, clear, limit = 200 }) {
    const t = await resolveTab(tabId); await dbg(t.id); const s = S(t.id);
    let rows = s.ws; if (filter) rows = rows.filter(m => (m.url || m.data || '').includes(filter));
    const res = rows.slice(-limit).map(m => `${m.t} ${m.event.padEnd(5)} ${m.requestId} ${m.url || m.data || ''}`).join('\n') || '(no WebSocket traffic captured)';
    if (clear) s.ws.length = 0; return res;
  },
  async http_request({ tabId, url, method = 'GET', headers = {}, body, credentials = 'include', maxChars = 30000 }) {
    const t = await resolveTab(tabId); await dbg(t.id);
    const expr = `(async () => { const r = await fetch(${JSON.stringify(url)}, { method: ${JSON.stringify(method)}, headers: ${JSON.stringify(headers)}, credentials: ${JSON.stringify(credentials)}, ${body !== undefined ? `body: ${JSON.stringify(typeof body === 'string' ? body : JSON.stringify(body))},` : ''} redirect: 'follow' });
      const h = {}; r.headers.forEach((v, k) => h[k] = v); return { status: r.status, statusText: r.statusText, url: r.url, redirected: r.redirected, headers: h, body: await r.text() }; })()`;
    const r = await cdp(t.id, 'Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception?.description || r.exceptionDetails.text) + ' (cross-origin requests are subject to CORS; use a tab on that origin)');
    const v = r.result.value; v.body = trunc(v.body || '', maxChars); return v;
  },
  async route_add({ tabId, urlPattern, action = 'fulfill', method, resourceType, status, body, contentType, headers, setHeaders, removeHeaders, url, newMethod, postData, replace }) {
    const t = await resolveTab(tabId); await dbg(t.id); const s = S(t.id);
    if (!urlPattern) throw new Error('urlPattern required, e.g. *://api.example.com/v1/* ');
    if (!['block', 'fulfill', 'modify', 'modify_response'].includes(action)) throw new Error('action: block | fulfill | modify | modify_response');
    const rule = { id: ++s.routeSeq, urlPattern, re: globRe(urlPattern), method, action: action === 'modify_response' ? 'modify' : action,
      stage: action === 'modify_response' ? 'Response' : 'Request', resourceType, status, body: typeof body === 'object' && body !== null ? JSON.stringify(body) : body, contentType, headers,
      setHeaders, removeHeaders, url, newMethod, postData, replace, hits: 0 };
    s.routes.push(rule); await syncFetch(t.id);
    return `route ${rule.id} added: ${action} ${method || 'ANY'} ${urlPattern}`;
  },
  async route_list({ tabId }) { const t = await resolveTab(tabId); const s = S(t.id); return s.routes.map(({ re, ...r }) => r); },
  async route_remove({ tabId, id, all }) {
    const t = await resolveTab(tabId); const s = S(t.id);
    s.routes = all ? [] : s.routes.filter(r => r.id !== id); await syncFetch(t.id); return `${s.routes.length} route(s) remain`;
  },
  async network_settings({ tabId, extraHeaders, blockUrls, cacheDisabled, conditions, userAgent }) {
    const t = await resolveTab(tabId); await dbg(t.id); const done = [];
    if (extraHeaders) { await cdp(t.id, 'Network.setExtraHTTPHeaders', { headers: extraHeaders }); done.push('extra headers set'); }
    if (blockUrls) { await cdp(t.id, 'Network.setBlockedURLs', { urls: blockUrls }); done.push(`${blockUrls.length} URL pattern(s) blocked`); }
    if (cacheDisabled !== undefined) { await cdp(t.id, 'Network.setCacheDisabled', { cacheDisabled }); done.push(`cache ${cacheDisabled ? 'disabled' : 'enabled'}`); }
    if (conditions) { const c = NETWORK[conditions]; if (!c) throw new Error('conditions: offline|slow-3g|fast-3g|4g|none'); await cdp(t.id, 'Network.emulateNetworkConditions', c); done.push(`network: ${conditions}`); }
    if (userAgent) { await cdp(t.id, 'Network.setUserAgentOverride', { userAgent }); done.push('user agent overridden'); }
    return done.join(', ') || 'nothing changed';
  },

  // ----- cookies & storage -----
  async cookies_get({ tabId, url, name }) {
    const t = await resolveTab(tabId); await dbg(t.id); const u = url || t.url;
    if (!sameSite(new URL(u).hostname, new URL(t.url).hostname)) throw new Error('url must be on the same site as the agent tab');
    let { cookies } = await cdp(t.id, 'Network.getCookies', { urls: [u] });
    if (name) cookies = cookies.filter(c => c.name === name);
    return cookies.map(c => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, expires: c.expires > 0 ? new Date(c.expires * 1000).toISOString() : 'session', httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite }));
  },
  async cookies_set({ tabId, name, value, url, domain, path = '/', secure, httpOnly, sameSite: ss, expiresInDays }) {
    const t = await resolveTab(tabId); await dbg(t.id);
    const p = { name, value, path, secure, httpOnly, sameSite: ss, ...(domain ? { domain } : { url: url || t.url }) };
    if (expiresInDays) p.expires = Date.now() / 1000 + expiresInDays * 86400;
    const host = domain ? domain.replace(/^\./, '') : new URL(url || t.url).hostname;
    if (!sameSite(host, new URL(t.url).hostname)) throw new Error('cookie must be for the agent tab\'s site');
    const r = await cdp(t.id, 'Network.setCookie', p); if (r && r.success === false) throw new Error('browser rejected cookie');
    return `cookie ${name} set`;
  },
  async cookies_delete({ tabId, name, url, domain, path }) {
    const t = await resolveTab(tabId); await dbg(t.id);
    await cdp(t.id, 'Network.deleteCookies', { name, ...(domain ? { domain } : { url: url || t.url }), path }); return `cookie ${name} deleted`;
  },
  async storage(a) { const t = await resolveTab(a.tabId); return inPage(t, 'storage', { kind: a.kind, action: a.action, key: a.key, value: a.value }, a.frameId); },
  async clear_site_data({ tabId, types = 'all' }) {
    const t = await resolveTab(tabId); await dbg(t.id); const origin = new URL(t.url).origin;
    await cdp(t.id, 'Storage.clearDataForOrigin', { origin, storageTypes: types }); return `cleared ${types} for ${origin}`;
  },

  // ----- emulation -----
  async emulate({ tabId, device, width, height, deviceScaleFactor, mobile, touch, userAgent, latitude, longitude, accuracy = 50, timezone, locale, colorScheme, reducedMotion, cpuThrottle, media }) {
    const t = await resolveTab(tabId); await dbg(t.id); const done = [], failed = [];
    const d = device ? DEVICES[device] : null; if (device && !d) throw new Error(`device: ${Object.keys(DEVICES).join(' | ')}`);
    const step = async (label, method, params) => { try { await cdp(t.id, method, params); done.push(label); } catch (e) { failed.push(`${label}: ${String(e.message || e).replace(/^.*"message":"([^"]+)".*$/, '$1')}`); } };
    const vw = width ?? d?.width, vh = height ?? d?.height;
    if (vw && vh) await step(`viewport ${vw}x${vh}`, 'Emulation.setDeviceMetricsOverride', { width: vw, height: vh, screenWidth: vw, screenHeight: vh, deviceScaleFactor: deviceScaleFactor ?? d?.deviceScaleFactor ?? 0, mobile: mobile ?? d?.mobile ?? false });
    if (touch ?? d?.touch) await step('touch', 'Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    if (userAgent ?? d?.userAgent) await step('user agent', 'Emulation.setUserAgentOverride', { userAgent: userAgent ?? d.userAgent });
    if (latitude !== undefined) await step(`geolocation ${latitude},${longitude}`, 'Emulation.setGeolocationOverride', { latitude, longitude, accuracy });
    if (timezone) await step(`timezone ${timezone}`, 'Emulation.setTimezoneOverride', { timezoneId: timezone });
    if (locale) await step(`locale ${locale}`, 'Emulation.setLocaleOverride', { locale });
    const features = [];
    if (colorScheme) features.push({ name: 'prefers-color-scheme', value: colorScheme });
    if (reducedMotion) features.push({ name: 'prefers-reduced-motion', value: reducedMotion });
    if (features.length || media) await step('media features', 'Emulation.setEmulatedMedia', { media: media || '', features });
    if (cpuThrottle) await step(`CPU ${cpuThrottle}x slower`, 'Emulation.setCPUThrottlingRate', { rate: cpuThrottle });
    return `applied: ${done.join(', ') || 'nothing'}${failed.length ? `\nnot available to extensions: ${failed.join('; ')}` : ''}\nReload the page if the site only reads these on load.`;
  },
  async emulate_reset({ tabId }) {
    const t = await resolveTab(tabId);
    await chrome.debugger.detach({ tabId: t.id }).catch(() => {}); attached.delete(t.id); TABSTATE.delete(t.id);
    return 'all emulation, network settings, routes and captured logs reset for this tab (debugger detached)';
  },

  // ----- performance -----
  async performance_metrics({ tabId }) {
    const t = await resolveTab(tabId); await dbg(t.id); await cdpTry(t.id, 'Performance.enable');
    const m = await cdp(t.id, 'Performance.getMetrics');
    const nav = await cdp(t.id, 'Runtime.evaluate', { returnByValue: true, expression: `(() => { const n = performance.getEntriesByType('navigation')[0]; const p = Object.fromEntries(performance.getEntriesByType('paint').map(e => [e.name, Math.round(e.startTime)])); const l = performance.getEntriesByType('largest-contentful-paint').pop(); return n ? { ttfb: Math.round(n.responseStart), domContentLoaded: Math.round(n.domContentLoadedEventEnd), load: Math.round(n.loadEventEnd), transferKB: Math.round(n.transferSize/1024), ...p, lcp: l ? Math.round(l.startTime) : undefined, resources: performance.getEntriesByType('resource').length } : null })()` });
    const keep = ['Nodes', 'JSEventListeners', 'Documents', 'Frames', 'LayoutCount', 'RecalcStyleCount', 'JSHeapUsedSize', 'JSHeapTotalSize', 'TaskDuration', 'ScriptDuration'];
    return { timingMs: nav.result.value, metrics: Object.fromEntries(m.metrics.filter(x => keep.includes(x.name)).map(x => [x.name, x.name.includes('Heap') ? `${(x.value / 1048576).toFixed(1)} MB` : Math.round(x.value * 1000) / 1000])) };
  },

  async save_click(a) {
    const t = await resolveTab(a.tabId);
    const timeout = Math.min(Math.max(a.timeoutMs || 30000, 2000), 180000);
    const run = (func, args = []) => chrome.scripting.executeScript({ target: { tabId: t.id, ...(a.frameId ? { frameIds: [a.frameId] } : {}) }, world: 'MAIN', func, args }).then(r => r && r[0] && r[0].result);
    await run(abSaveHook, [timeout]);
    const origin = (() => { try { return new URL(t.url).origin; } catch { return ''; } })();
    let dl = null;
    const onCreated = (d) => {   // a real browser download from this site: stop it before any Save dialog, fetch it ourselves
      const u = d.finalUrl || d.url || '';
      if (dl || d.byExtensionId || !(u.startsWith('blob:' + origin) || u.startsWith(origin) || (d.referrer || '').startsWith(origin) || u.startsWith('data:'))) return;
      dl = d; chrome.downloads.cancel(d.id).catch(() => {}); chrome.downloads.erase({ id: d.id }).catch(() => {});
    };
    chrome.downloads.onCreated.addListener(onCreated);
    try {
      await HANDLERS.click({ tabId: t.id, frameId: a.frameId, ref: a.ref, selector: a.selector, label: a.label, human: a.human });
      const end = Date.now() + timeout;
      while (Date.now() < end) {
        const s = await run(() => window.__abSaved).catch(() => null);
        if (s && s.error) throw new Error(s.error);
        if (s && s.b64 != null) return { __saved: true, name: s.name, data: s.b64, size: s.size, how: s.how };
        if (s && s.url) return { __saved: true, url: s.url, name: s.name, how: s.how };
        if (dl) {
          const u = dl.finalUrl || dl.url, name = (dl.filename || '').split(/[\\/]/).pop() || '';
          if (/^(blob|data):/.test(u)) {
            const b = await run(async (href) => { const bl = await (await fetch(href)).blob(); const x = new Uint8Array(await bl.arrayBuffer()); let s = ''; for (let i = 0; i < x.length; i += 0x8000) s += String.fromCharCode.apply(null, x.subarray(i, i + 0x8000)); return { b64: btoa(s), size: bl.size }; }, [u]).catch(e => ({ err: String(e) }));
            if (!b || b.err) throw new Error(`the page started a download of ${u.slice(0, 60)} but it could not be read back (${b && b.err})`);
            return { __saved: true, name, data: b.b64, size: b.size, how: 'download' };
          }
          return { __saved: true, url: u, name, how: 'download' };
        }
        await sleep(300);
      }
      throw new Error(`clicked, but the page produced no file within ${Math.round(timeout / 1000)}s (maybe the click opened a menu or a new page: read it, then save_click the real button)`);
    } finally {
      chrome.downloads.onCreated.removeListener(onCreated);
      await run(() => { window.__abArmed = 0; }).catch(() => {});
    }
  },
  // ----- downloads -----
  async download({ tabId, url, filename, wait = true }) {
    const t = await resolveTab(tabId);
    const abs = new URL(url, t.url).href;
    const id = await chrome.downloads.download({ url: abs, filename, conflictAction: 'uniquify', saveAs: false });
    agentDownloads.add(id);
    return wait ? dlInfo(await waitDownload(id)) : { downloadId: id, state: 'in_progress' };
  },
  async downloads_list({ limit = 20 }) {
    const items = await chrome.downloads.search({ orderBy: ['-startTime'], limit: 200 });
    return items.filter(d => agentDownloads.has(d.id)).slice(0, limit).map(dlInfo);
  },
  async download_wait({ downloadId, timeoutMs = 120000 }) {
    if (!agentDownloads.has(downloadId)) throw new Error('not an agent download');
    return dlInfo(await waitDownload(downloadId, timeoutMs));
  },
};

importScripts('features.js');
