// Clipboard helper document (MV3 service workers have no DOM/clipboard).
chrome.runtime.onMessage.addListener((m, _s, respond) => {
  if (m?.target !== 'offscreen') return;
  const t = document.getElementById('t');
  if (m.type === 'clip-read') { t.value = ''; t.focus(); document.execCommand('paste'); respond({ text: t.value }); }
  else if (m.type === 'clip-write') { t.value = m.text; t.select(); const ok = document.execCommand('copy'); respond({ ok }); }
  return true;
});
