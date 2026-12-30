const $ = (id) => document.getElementById(id);
const ctl = (action, extra = {}) => browser.runtime.sendMessage({ type: 'popup-control', action, ...extra }).then(render);
let st = null;
function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v);
  for (const k of kids) e.append(k?.nodeType ? k : document.createTextNode(String(k ?? '')));
  return e;
}
async function render() {
  st = await browser.runtime.sendMessage({ type: 'popup-state' }); if (!st) return;
  $('dot').className = 'dot' + (st.connected ? ' on' : '');
  $('ver').textContent = `v${st.version} · ${st.host}`;
  $('status').textContent = st.connected ? 'Connected to local agents.' : `Not connected: ${st.lastError}`;
  $('stop').textContent = st.stopped ? '▶ RESUME' : 'STOP'; $('stop').className = st.stopped ? 'resume' : '';
  const pend = $('pending'); const sig = st.pending.map(q => q.id).join(',');
  $('pendSec').hidden = !st.pending.length;
  if (pend.dataset.sig !== sig) {
    pend.dataset.sig = sig; pend.replaceChildren();
    for (const q of st.pending) {
      const note = el('textarea', { placeholder: 'Optional note to the agent' });
      const row = el('div', { class: 'row' });
      for (const [v, text, yes] of q.choices) row.append(el('button', { class: yes ? 'pri' : '', onclick: () => browser.runtime.sendMessage({ type: 'mc-answer', id: q.id, value: v, note: note.value }).then(render) }, text));
      pend.append(el('div', { class: 'card' }, el('b', {}, q.title), el('div', { class: 'mut' }, q.detail || ''), note, row));
    }
  }
  $('tabState').textContent = st.settings.allowAllTabs ? 'Agents may use every tab.' : st.activeShared ? 'This tab is shared with agents.' : 'Agents cannot see this tab.';
  $('share').textContent = st.activeShared ? 'Stop sharing this tab' : 'Share this tab with agents';
  $('share').hidden = st.settings.allowAllTabs;
  $('tabs').textContent = st.agentTabs.length ? 'Agent tabs: ' + st.agentTabs.map(t => `${t.id} ${t.title}`).join(' · ') : '';
  $('burpSec').hidden = st.host === 'Tor Browser'; $('burpOff').hidden = !st.burp;
  $('burpState').textContent = st.burp ? `All traffic goes through ${st.burp.host}:${st.burp.port}` : 'Off';
  $('ntools').textContent = st.tools.length; $('tools').textContent = st.tools.join(' · ');
  $('log').replaceChildren(...st.log.map(e => el('div', { class: e.ok ? '' : 'err' }, `${e.t}  ${e.text}`)));
  if (document.activeElement?.id !== 'label') { $('label').value = st.settings.label; }
  $('approvalMode').value = st.settings.approvalMode; $('allowAll').checked = st.settings.allowAllTabs; $('autopilot').checked = !!st.settings.autopilot;
}
$('stop').onclick = () => ctl(st?.stopped ? 'resume' : 'stop');
$('share').onclick = () => ctl(st.activeShared ? 'unshare' : 'share', { tabId: st.activeId });
$('autopilot').onchange = () => ctl('settings', { values: { autopilot: $('autopilot').checked } });
$('approvalMode').onchange = () => ctl('settings', { values: { approvalMode: $('approvalMode').value } });
$('allowAll').onchange = () => ctl('settings', { values: { allowAllTabs: $('allowAll').checked } });
$('label').onchange = () => ctl('settings', { values: { label: $('label').value.trim() } });
$('burpOn').onclick = () => { const [host, port] = $('burpAddr').value.trim().split(':'); ctl('burp', { proxy: { host: host || '127.0.0.1', port: Number(port) || 8080 } }); };
$('burpOff').onclick = () => ctl('burp', { proxy: null });
$('reload').onclick = () => browser.runtime.reload();
setInterval(render, 1500); render();
