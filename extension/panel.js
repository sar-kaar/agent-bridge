const $ = (id) => document.getElementById(id);
const send = (m) => chrome.runtime.sendMessage(m);
const ctl = (action, extra = {}) => send({ type: 'mc-control', action, ...extra }).then(render);
let state = null;

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v);
  for (const k of kids) e.append(k?.nodeType ? k : document.createTextNode(String(k ?? '')));
  return e;
}

async function render() {
  state = await send({ type: 'mc-state' });
  if (!state) return;
  $('dot').className = 'dot ' + (state.connected ? 'on' : 'off');
  $('ver').textContent = `v${state.version} · ${state.browser}`;
  $('status').textContent = state.connected ? 'Connected to local agents.' : `Not connected${state.error ? ': ' + state.error : ''}`;
  const stop = $('stop'); stop.textContent = state.stopped ? '▶ RESUME' : 'STOP'; stop.className = state.stopped ? 'resume' : '';

  // pending approvals / handoffs
  const pend = $('pending');
  $('pendingSec').hidden = !state.pending.length;
  const sig = state.pending.map(q => q.id).join(',');
  if (pend.dataset.sig !== sig) { pend.dataset.sig = sig; pend.replaceChildren();
  for (const q of state.pending) {
    const note = el('textarea', { placeholder: 'Optional note to the agent' });
    const row = el('div', { class: 'row' });
    for (const [val, text, yes] of q.choices) row.append(el('button', { class: yes ? 'pri' : '', onclick: () => send({ type: 'mc-answer', id: q.id, value: val, note: note.value }).then(render) }, text));
    pend.append(el('div', { class: `card ${q.kind}` }, el('b', {}, (q.kind === 'handoff' ? '🙋 Your turn: ' : q.kind === 'question' ? '💬 ' : '🤖 Agent wants to: ') + q.title), el('pre', {}, q.detail || ''), note, row));
  } }

  // log
  const log = $('log'); const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 20;
  log.replaceChildren(...state.log.map(e => el('div', { class: e.ok === false ? 'err' : e.kind === 'ask' || e.kind === 'answer' ? 'ask' : e.kind === 'control' ? 'ctl' : '' }, `${e.t}  ${e.text}`)));
  if (atBottom) log.scrollTop = log.scrollHeight;

  // recorder & skills
  const rec = !!state.recording;
  $('recStart').hidden = rec; $('recStop').hidden = !rec; $('recName').hidden = !rec;
  $('recState').textContent = rec ? `⏺ Recording tab ${state.recording.tabId}: ${state.recording.steps} step(s) so far. Do the task, then name it and Save.` : 'Record what you do in the current tab; agents can replay it later (skill_run). Passwords are never stored.';
  $('skills').replaceChildren(...state.skills.map(s => el('div', { class: 'skill' }, el('span', {}, `${s.name} `, el('span', { class: 'mut' }, `${s.steps} steps`)), el('button', { onclick: () => confirmDelete(s.name) }, 'delete'))));

  // settings
  const st = state.settings;
  if (document.activeElement?.tagName !== 'TEXTAREA') {
    $('approvalMode').value = st.approvalMode; $('notify').checked = st.notifyApprovals; $('autopilot').checked = !!st.autopilot; $('scopeAll').checked = !!st.scopeAll; $('allowHistory').checked = st.allowHistory;
    $('allowAll').checked = state.allowAllTabs; $('allWarn').hidden = !state.allowAllTabs;
    $('scopeAllow').value = (st.scope?.allow || []).join('\n'); $('scopeDeny').value = (st.scope?.deny || []).join('\n');
  }
  const px = state.proxy;
  const proxied = px && px.mode && px.mode !== 'system' && px.mode !== 'direct' && px.controlledBy === 'controlled_by_this_extension';
  $('proxy').textContent = proxied ? `🔀 Proxy active (Agent Bridge): ${px.mode}${px.pac ? ' — ' + (px.pac.match(/PROXY [^"]+/) || [''])[0] : ''}` : 'Proxy: not set by Agent Bridge';
  $('proxyClear').hidden = !proxied;
}
function confirmDelete(name) { const b = event.target; if (b.dataset.sure) ctl('skill-delete', { name }); else { b.dataset.sure = 1; b.textContent = 'sure?'; } }

$('stop').onclick = () => ctl(state?.stopped ? 'resume' : 'stop');
$('clearLog').onclick = () => ctl('clear-log');
$('recStart').onclick = () => ctl('rec-start');
$('recStop').onclick = () => ctl('rec-stop', { name: $('recName').value.trim() });
$('scopeAll').onchange = () => ctl('settings', { values: { scopeAll: $('scopeAll').checked } });
$('autopilot').onchange = () => ctl('settings', { values: { autopilot: $('autopilot').checked } });
$('approvalMode').onchange = () => ctl('settings', { values: { approvalMode: $('approvalMode').value } });
$('notify').onchange = () => ctl('settings', { values: { notifyApprovals: $('notify').checked } });
$('allowHistory').onchange = () => ctl('settings', { values: { allowHistory: $('allowHistory').checked } });
$('allowAll').onchange = () => ctl('settings', { values: { allowAllTabs: $('allowAll').checked } });
$('saveScope').onclick = () => {
  const lines = (id) => $(id).value.split(/[\n,]/).map(s => s.trim()).filter(Boolean);
  const allow = lines('scopeAllow'), deny = lines('scopeDeny');
  ctl('settings', { values: { scope: allow.length || deny.length ? { allow, deny } : null } });
};
$('proxyClear').onclick = () => ctl('proxy-clear');
$('burpOn').onclick = () => {
  const [host, port] = $('burpAddr').value.trim().split(':');
  ctl('proxy-burp', { host: host || '127.0.0.1', port: Number(port) || 8080 });
};
$('update').onclick = async () => {
  const say = (t) => { $('updateMsg').textContent = ` v${chrome.runtime.getManifest().version}: ${t}`; };
  say('checking…');
  try {
    const { status } = await chrome.runtime.requestUpdateCheck();
    if (status === 'update_available') { say('updating…'); setTimeout(() => chrome.runtime.reload(), 800); }
    else say(status === 'throttled' ? 'Brave limits how often it checks; restart Brave to update now' : 'up to date');
  } catch (e) { say(e.message); }
};
chrome.runtime.onMessage.addListener((m) => { if (m?.type === 'mc-update') render(); });
setInterval(render, 3000);
render();
