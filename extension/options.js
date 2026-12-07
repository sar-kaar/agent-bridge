const $ = (id) => document.getElementById(id);

async function load() {
  const c = await chrome.storage.local.get({ token: '', label: '', allowAllTabs: false });
  $('token').value = c.token; $('label').value = c.label; $('allowAll').checked = c.allowAllTabs;
  $('allWarn').hidden = !c.allowAllTabs;
  refresh();
}
async function refresh() {
  const s = await chrome.runtime.sendMessage('status').catch(() => null);
  const el = $('status');
  if (s?.connected) { el.className = 'ok'; el.textContent = `Connected to local agents (${s.name})`; }
  else { el.className = 'bad'; el.textContent = `Not connected${s?.error ? ': ' + s.error : ''}`; }
}
$('allowAll').onchange = () => { $('allWarn').hidden = !$('allowAll').checked; };
$('save').onclick = async () => {
  await chrome.storage.local.set({ token: $('token').value.trim(), label: $('label').value.trim(), allowAllTabs: $('allowAll').checked });
  setTimeout(refresh, 800);
};
$('reconnect').onclick = async () => { await chrome.runtime.sendMessage('reconnect'); setTimeout(refresh, 800); };
setInterval(refresh, 2000);
load();
