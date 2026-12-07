// Records the USER's real actions (isTrusted events only) in this tab while a recording is active.
// Runs in the extension's isolated world. Passwords are never stored: they become {{password}}.
(() => {
  if (globalThis.__agentRecorder) return;
  globalThis.__agentRecorder = true;
  const clean = (s, n = 80) => (s || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const label = (el) => clean(el.getAttribute?.('aria-label') || (el.labels && el.labels[0]?.innerText) || el.getAttribute?.('placeholder') ||
    (['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName) ? '' : el.innerText) || el.getAttribute?.('title') || el.getAttribute?.('name') || el.value || '');
  function sel(el) {
    if (el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) return '#' + CSS.escape(el.id);
    for (const a of ['data-testid', 'data-test', 'data-qa', 'data-cy', 'name', 'aria-label', 'placeholder']) {
      const v = el.getAttribute?.(a);
      if (v) { const s = `${el.tagName.toLowerCase()}[${a}="${CSS.escape(v)}"]`; if (document.querySelectorAll(s).length === 1) return s; }
    }
    const parts = []; let n = el;
    while (n && n.nodeType === 1 && n !== document.body && parts.length < 8) {
      if (n.id && document.querySelectorAll('#' + CSS.escape(n.id)).length === 1) { parts.unshift('#' + CSS.escape(n.id)); break; }
      let part = n.tagName.toLowerCase();
      const sib = n.parentElement ? [...n.parentElement.children].filter(c => c.tagName === n.tagName) : [];
      if (sib.length > 1) part += `:nth-of-type(${sib.indexOf(n) + 1})`;
      parts.unshift(part); n = n.parentElement;
    }
    return parts.join(' > ');
  }
  const send = (step) => chrome.runtime.sendMessage({ type: 'rec-step', step: { ...step, url: location.href, t: Date.now() } }).catch(() => {});
  const isText = (el) => (el.tagName === 'TEXTAREA') || el.isContentEditable || (el.tagName === 'INPUT' && !['checkbox', 'radio', 'submit', 'button', 'file', 'image', 'reset', 'range', 'color'].includes(el.type));
  const valueOf = (el) => el.type === 'password' ? '{{password}}' : (el.isContentEditable ? el.innerText : el.value);
  const lastSent = new WeakMap();
  const sendType = (el) => { const v = valueOf(el); if (lastSent.get(el) === v) return; lastSent.set(el, v); send({ action: 'type', selector: sel(el), label: label(el), value: v, secret: el.type === 'password' || undefined }); };

  addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    const raw = e.composedPath().find(n => n.nodeType === 1);
    if (!raw) return;
    const el = raw.closest('a,button,summary,label,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[onclick],input[type=submit],input[type=button],input[type=image]') || raw;
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName) && !['submit', 'button', 'image'].includes(el.type)) return;
    if (el.tagName === 'LABEL' && el.control && ['checkbox', 'radio'].includes(el.control.type)) return; // recorded via change
    document.querySelectorAll('input,textarea,[contenteditable]').forEach(i => { if (i === document.activeElement && isText(i)) sendType(i); });
    send({ action: 'click', selector: sel(el), label: label(el), tag: el.tagName.toLowerCase() });
  }, true);
  addEventListener('change', (e) => {
    if (!e.isTrusted) return;
    const el = e.target;
    if (el.tagName === 'SELECT') send({ action: 'select', selector: sel(el), label: label(el), value: clean(el.selectedOptions[0]?.text, 200) });
    else if (['checkbox', 'radio'].includes(el.type)) send({ action: 'check', selector: sel(el), label: label(el), checked: el.checked });
    else if (el.type === 'file') send({ action: 'upload', selector: sel(el), label: label(el), files: '{{files}}' });
    else if (isText(el)) sendType(el);
  }, true);
  addEventListener('keydown', (e) => {
    if (!e.isTrusted || e.key !== 'Enter' || e.isComposing) return;
    const el = e.composedPath().find(n => n.nodeType === 1);
    if (el && isText(el) && el.tagName !== 'TEXTAREA') { sendType(el); send({ action: 'press', key: 'Enter', selector: sel(el) }); }
  }, true);
})();
