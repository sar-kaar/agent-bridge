// Page-side engine. Injected with chrome.scripting into the extension's ISOLATED world
// (page scripts cannot see or tamper with it). Exposes globalThis.__agentOp(op, args).
(() => {
  if (globalThis.__agentOp) return;
  const SEL = 'a[href],button,input:not([type=hidden]),select,textarea,summary,details,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=option],[role=switch],[role=combobox],[role=textbox],[role=searchbox],[role=slider],[role=spinbutton],[role=treeitem],[contenteditable=""],[contenteditable="true"],[onclick],[tabindex]:not([tabindex="-1"]),label[for],video,audio';
  const TEXT_TAGS = new Set(['P', 'LI', 'TD', 'TH', 'DT', 'DD', 'BLOCKQUOTE', 'PRE', 'FIGCAPTION', 'CAPTION', 'LEGEND']);
  const clean = (s, n = 100) => (s || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const refs = () => (globalThis.__agentRefs ||= [null]);

  function visible(el) {
    if (!el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && +s.opacity !== 0;
  }
  function inViewport(el) {
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  }
  function deepAll(root, sel, acc = []) {
    root.querySelectorAll(sel).forEach(e => acc.push(e));
    root.querySelectorAll('*').forEach(e => { if (e.shadowRoot) deepAll(e.shadowRoot, sel, acc); });
    return acc;
  }
  function label(el) {
    let n = el.getAttribute('aria-label') || '';
    if (!n && el.getAttribute('aria-labelledby')) n = el.getAttribute('aria-labelledby').split(/\s+/).map(i => document.getElementById(i)?.innerText || '').join(' ');
    if (!n && el.labels && el.labels.length) n = el.labels[0].innerText;
    if (!n) n = el.getAttribute('placeholder') || '';
    if (!n && !['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) n = el.innerText || el.textContent || '';
    if (!n && el.tagName === 'INPUT' && ['submit', 'button', 'reset'].includes(el.type)) n = el.value;
    if (!n) n = el.getAttribute('title') || el.getAttribute('alt') || el.getAttribute('name') || el.id || '';
    if (!n) { const img = el.querySelector?.('img[alt],svg[aria-label]'); if (img) n = img.getAttribute('alt') || img.getAttribute('aria-label'); }
    return clean(n);
  }
  function role(el) {
    const r = el.getAttribute('role'); if (r) return r;
    const t = el.tagName;
    if (t === 'A') return 'link';
    if (t === 'BUTTON' || t === 'SUMMARY') return 'button';
    if (t === 'SELECT') return el.multiple ? 'listbox' : 'combobox';
    if (t === 'TEXTAREA') return 'textbox[multiline]';
    if (t === 'INPUT') {
      const ty = (el.type || 'text').toLowerCase();
      if (['checkbox', 'radio', 'range', 'color', 'file'].includes(ty)) return ty === 'range' ? 'slider' : ty === 'file' ? 'file-upload' : ty;
      if (['submit', 'button', 'reset', 'image'].includes(ty)) return 'button';
      return `textbox[${ty}]`;
    }
    if (el.isContentEditable) return 'textbox[editable]';
    return t.toLowerCase();
  }
  function describe(el, i) {
    let line = `[${i}] ${role(el)} "${label(el)}"`;
    const href = el.tagName === 'A' && el.getAttribute('href');
    if (href && !href.startsWith('javascript')) line += ` -> ${clean(href, 80)}`;
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      if (['checkbox', 'radio'].includes(el.type)) line += el.checked ? ' [checked]' : ' [unchecked]';
      else if (el.type === 'file') line += el.files?.length ? ` files=${[...el.files].map(f => f.name).join(',')}` : ' (no file)';
      else if (el.value) line += el.type === 'password' ? ' value=•••' : ` value="${clean(el.value, 60)}"`;
      if (el.required) line += ' [required]';
    }
    if (el.tagName === 'SELECT') line += ` selected="${[...el.selectedOptions].map(o => clean(o.text, 40)).join(', ')}" options=${el.options.length}`;
    if (el.getAttribute('aria-expanded')) line += ` [expanded=${el.getAttribute('aria-expanded')}]`;
    if (el.getAttribute('aria-checked')) line += ` [checked=${el.getAttribute('aria-checked')}]`;
    if (el.getAttribute('aria-selected') === 'true') line += ' [selected]';
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') line += ' [disabled]';
    return line;
  }
  function addRef(el) {
    const R = refs(); const existing = R.indexOf(el);
    if (existing > 0) return existing;
    R.push(el); return R.length - 1;
  }
  function textMatch(hay, needle, exact) {
    hay = clean(hay, 10000).toLowerCase(); needle = clean(needle, 10000).toLowerCase();
    return exact ? hay === needle : hay.includes(needle);
  }
  function resolve(a) {
    if (a.ref !== undefined && a.ref !== null) {
      const el = refs()[a.ref];
      if (!el || !el.isConnected) throw new Error(`ref ${a.ref} not found or stale; take a new snapshot`);
      return el;
    }
    if (a.selector) {
      const all = deepAll(document, a.selector);
      const el = all.find(visible) || all[0];
      if (!el) throw new Error(`no element matches selector ${a.selector}`);
      return el;
    }
    if (a.text) {
      const inter = deepAll(document, SEL).filter(visible);
      let el = inter.find(e => textMatch(label(e), a.text, true)) || inter.find(e => textMatch(label(e), a.text, false));
      if (!el) {
        const cands = deepAll(document, 'body *').filter(e => visible(e) && textMatch(e.innerText || '', a.text, false));
        el = cands.sort((x, y) => (x.innerText || '').length - (y.innerText || '').length)[0];
      }
      if (!el) throw new Error(`no visible element with text "${a.text}"`);
      return el;
    }
    throw new Error('give a target: ref (from snapshot), selector, or text');
  }
  function rectOf(el) {
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height, scrollX, scrollY, dpr: devicePixelRatio };
  }
  function toMarkdown(root, max) {
    let out = '';
    const walk = (n, list) => {
      if (out.length > max) return;
      if (n.nodeType === 3) { out += n.textContent.replace(/\s+/g, ' '); return; }
      if (n.nodeType !== 1) return;
      const el = n, t = el.tagName;
      if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG'].includes(t) || !visible(el)) return;
      if (/^H[1-6]$/.test(t)) { out += `\n\n${'#'.repeat(+t[1])} ${clean(el.innerText, 300)}\n\n`; return; }
      if (t === 'A') { const tx = clean(el.innerText, 200); out += tx ? `[${tx}](${el.href})` : ''; return; }
      if (t === 'IMG') { out += el.alt ? `![${clean(el.alt, 100)}](${el.src})` : ''; return; }
      if (t === 'BR') { out += '\n'; return; }
      if (t === 'PRE') { out += `\n\`\`\`\n${el.innerText}\n\`\`\`\n`; return; }
      if (t === 'CODE') { out += `\`${el.innerText}\``; return; }
      if (t === 'LI') { out += `\n${list === 'OL' ? '1.' : '-'} `; el.childNodes.forEach(c => walk(c, list)); return; }
      if (t === 'TR') { out += '\n| ' + [...el.cells].map(c => clean(c.innerText, 100)).join(' | ') + ' |'; return; }
      if (t === 'STRONG' || t === 'B') { out += `**${clean(el.innerText, 300)}**`; return; }
      const block = ['P', 'DIV', 'SECTION', 'ARTICLE', 'UL', 'OL', 'TABLE', 'BLOCKQUOTE', 'HEADER', 'FOOTER', 'MAIN', 'NAV', 'FORM'].includes(t);
      if (block) out += '\n';
      el.childNodes.forEach(c => walk(c, t === 'UL' || t === 'OL' ? t : list));
      if (block) out += '\n';
    };
    walk(root);
    return out.replace(/\n{3,}/g, '\n\n').trim();
  }

  function cssPath(el) {
    if (el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) return '#' + CSS.escape(el.id);
    for (const a of ['data-testid', 'data-test', 'data-qa', 'data-cy', 'name', 'aria-label']) {
      const v = el.getAttribute && el.getAttribute(a);
      if (v) { const sel = `${el.tagName.toLowerCase()}[${a}="${CSS.escape(v)}"]`; if (document.querySelectorAll(sel).length === 1) return sel; }
    }
    const parts = []; let n = el;
    while (n && n.nodeType === 1 && n !== document.body && parts.length < 8) {
      let part = n.tagName.toLowerCase();
      if (n.id && document.querySelectorAll('#' + CSS.escape(n.id)).length === 1) { parts.unshift('#' + CSS.escape(n.id)); break; }
      const sib = n.parentElement ? [...n.parentElement.children].filter(c => c.tagName === n.tagName) : [];
      if (sib.length > 1) part += `:nth-of-type(${sib.indexOf(n) + 1})`;
      parts.unshift(part); n = n.parentElement;
    }
    return parts.join(' > ');
  }
  function shadowHost(id, css) {
    let host = document.getElementById(id);
    if (host) host.remove();
    host = document.createElement('div'); host.id = id;
    host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;' + (css || '');
    const root = host.attachShadow({ mode: 'closed' });
    document.documentElement.appendChild(host);
    return { host, root };
  }

  const OPS = {
    snapshot({ maxChars = 25000, includeText = false, viewportOnly = false }) {
      globalThis.__agentRefs = [null];
      const out = []; let len = 0, truncated = false;
      const add = (line) => { if (len + line.length > maxChars) { truncated = true; return; } out.push(line); len += line.length + 1; };
      const walk = (root) => {
        for (const el of root.querySelectorAll('*')) {
          if (truncated) return;
          if (viewportOnly && el.getBoundingClientRect && !inViewport(el)) { if (el.shadowRoot) walk(el.shadowRoot); continue; }
          if (/^H[1-6]$/.test(el.tagName) && visible(el)) { const tx = clean(el.innerText, 150); if (tx) add(`${'#'.repeat(+el.tagName[1])} ${tx}`); }
          else if (el.tagName === 'IFRAME' && visible(el)) add(`[iframe] ${clean(el.src, 100)} (use frames_list + frameId to act inside)`);
          else if (includeText && TEXT_TAGS.has(el.tagName) && visible(el) && !el.querySelector(SEL)) { const tx = clean(el.innerText, 300); if (tx) add(`  "${tx}"`); }
          if (el.matches(SEL) && visible(el) && !(el.tagName === 'LABEL' && el.control)) add(describe(el, addRef(el)));
          if (el.shadowRoot) walk(el.shadowRoot);
        }
      };
      walk(document);
      return { url: location.href, title: document.title, scroll: `${Math.round(scrollY)}/${Math.max(0, document.documentElement.scrollHeight - innerHeight)}`,
        viewport: `${innerWidth}x${innerHeight}`, text: out.join('\n') + (truncated ? '\n… (truncated: raise maxChars, use viewportOnly, find, or scroll)' : '') };
    },
    find({ text, selector, role: wantRole, exact = false, limit = 30 }) {
      let els = selector ? deepAll(document, selector) : deepAll(document, SEL);
      els = els.filter(visible);
      if (text) {
        let m = els.filter(e => textMatch(label(e), text, exact));
        if (!m.length && !selector) m = deepAll(document, 'body *').filter(e => visible(e) && !e.children.length && textMatch(e.innerText || '', text, exact));
        els = m;
      }
      if (wantRole) els = els.filter(e => role(e).startsWith(wantRole));
      return els.slice(0, limit).map(e => describe(e, addRef(e))).join('\n') || 'no matches';
    },
    point(a) {
      const el = resolve(a);
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const root = el.getRootNode(); const hit = (root.elementFromPoint ? root : document).elementFromPoint(x, y);
      const covered = hit && hit !== el && !el.contains(hit) && !hit.contains(el) && !(hit.shadowRoot && hit.shadowRoot.contains(el)) ? `${hit.tagName.toLowerCase()}${hit.id ? '#' + hit.id : ''}.${[...hit.classList].slice(0, 2).join('.')} "${clean(hit.innerText, 40)}"` : null;
      return { x, y, covered, tag: el.tagName, type: el.type || '', rect: rectOf(el) };
    },
    focus(a) {
      const el = resolve(a);
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      el.focus();
      if (a.select) {
        if (typeof el.select === 'function' && !['checkbox', 'radio', 'file'].includes(el.type)) el.select();
        else { const s = getSelection(); const rg = document.createRange(); rg.selectNodeContents(el); s.removeAllRanges(); s.addRange(rg); }
      }
      return { tag: el.tagName, type: el.type || '', focused: document.activeElement === el || el.contains(document.activeElement) };
    },
    info(a) {
      const el = resolve(a); const cs = getComputedStyle(el);
      const attrs = {}; for (const at of el.attributes) attrs[at.name] = at.value.slice(0, 300);
      return { tag: el.tagName.toLowerCase(), role: role(el), name: label(el), type: el.type || undefined, value: el.type === 'password' ? (el.value ? '•••' : '') : el.value,
        checked: el.checked, disabled: !!el.disabled, visible: visible(el), inViewport: inViewport(el), attributes: attrs, rect: rectOf(el),
        style: { display: cs.display, visibility: cs.visibility, opacity: cs.opacity, color: cs.color, background: cs.backgroundColor, fontSize: cs.fontSize, cursor: cs.cursor, position: cs.position, zIndex: cs.zIndex },
        text: clean(el.innerText, 500), outerHTML: el.outerHTML.slice(0, 1500) };
    },
    select(a) {
      const el = resolve(a);
      if (el.tagName !== 'SELECT') throw new Error('element is not a <select>; click it and pick the option instead');
      const want = Array.isArray(a.values) ? a.values : [a.value];
      const opts = [...el.options];
      const picked = want.map(v => opts.find(o => o.value === v || clean(o.text) === v) || opts.find(o => clean(o.text).toLowerCase().includes(String(v).toLowerCase())));
      if (picked.some(o => !o)) throw new Error('option not found. Options: ' + opts.map(o => clean(o.text)).join(' | '));
      if (el.multiple) opts.forEach(o => { o.selected = picked.includes(o); }); else el.value = picked[0].value;
      el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
      return { selected: picked.map(o => clean(o.text)) };
    },
    state(a) { const el = resolve(a); return { checked: el.checked ?? el.getAttribute('aria-checked') === 'true', tag: el.tagName, type: el.type || '' }; },
    scrollInto(a) { const el = resolve(a); el.scrollIntoView({ block: a.block || 'center', behavior: 'instant' }); return { scrollY: Math.round(scrollY) }; },
    scrollBy({ dx = 0, dy = 600, to }) {
      if (to === 'top') scrollTo(0, 0); else if (to === 'bottom') scrollTo(0, document.documentElement.scrollHeight); else scrollBy(dx, dy);
      return { scrollY: Math.round(scrollY), max: Math.max(0, document.documentElement.scrollHeight - innerHeight) };
    },
    text(a) {
      const el = (a.ref !== undefined || a.selector || a.text) ? resolve(a) : document.body;
      return { url: location.href, title: document.title, text: (el?.innerText || '').slice(0, a.maxChars || 20000) };
    },
    html(a) {
      const el = (a.ref !== undefined || a.selector || a.text) ? resolve(a) : document.documentElement;
      const h = a.inner ? el.innerHTML : el.outerHTML;
      return { length: h.length, html: h.slice(0, a.maxChars || 50000) };
    },
    markdown({ maxChars = 30000 }) { return { url: location.href, title: document.title, markdown: toMarkdown(document.body, maxChars).slice(0, maxChars) }; },
    links({ filter, limit = 300 }) {
      const seen = new Set();
      return deepAll(document, 'a[href]').filter(a => visible(a)).map(a => ({ text: label(a), href: a.href }))
        .filter(l => !seen.has(l.href) && seen.add(l.href) && (!filter || l.href.includes(filter) || l.text.toLowerCase().includes(filter.toLowerCase()))).slice(0, limit);
    },
    tables(a) {
      const list = (a.ref !== undefined || a.selector || a.text) ? [resolve(a)] : deepAll(document, 'table').filter(visible);
      return list.slice(0, a.limit || 10).map((t, i) => ({ index: i, rows: [...t.rows].slice(0, a.maxRows || 200).map(r => [...r.cells].map(c => clean(c.innerText, 200))) }));
    },
    check({ text, textGone, selector, selectorGone, urlContains }) {
      const body = document.body?.innerText || '';
      return (!text || body.includes(text)) && (!textGone || !body.includes(textGone))
        && (!selector || deepAll(document, selector).some(visible)) && (!selectorGone || !deepAll(document, selectorGone).some(visible))
        && (!urlContains || location.href.includes(urlContains));
    },
    mark(a) { const el = resolve(a); el.setAttribute('data-agent-pick', a.nonce); return { tag: el.tagName, type: el.type || '' }; },
    jsClick(a) {
      const el = resolve(a); el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect(); const o = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
      for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) el.dispatchEvent(new (t.startsWith('pointer') ? PointerEvent : MouseEvent)(t, o));
      el.click(); return { ok: true };
    },
    highlight(a) {
      const el = resolve(a); el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect(); const d = document.createElement('div');
      d.style.cssText = `position:fixed;left:${r.left - 3}px;top:${r.top - 3}px;width:${r.width + 6}px;height:${r.height + 6}px;border:3px solid #7c3aed;border-radius:4px;z-index:2147483647;pointer-events:none;box-shadow:0 0 0 9999px rgba(124,58,237,.08)`;
      document.documentElement.appendChild(d); setTimeout(() => d.remove(), a.ms || 2000); return { ok: true };
    },
    storage({ kind = 'local', action = 'get', key, value }) {
      const st = kind === 'session' ? sessionStorage : localStorage;
      if (action === 'get') { if (key) return { [key]: st.getItem(key) }; const o = {}; for (let i = 0; i < st.length; i++) { const k = st.key(i); o[k] = (st.getItem(k) || '').slice(0, 2000); } return o; }
      if (action === 'set') { st.setItem(key, value); return { ok: true }; }
      if (action === 'remove') { st.removeItem(key); return { ok: true }; }
      if (action === 'clear') { st.clear(); return { ok: true }; }
      throw new Error('action must be get|set|remove|clear');
    },
    pageInfo() {
      return { url: location.href, title: document.title, readyState: document.readyState, viewport: `${innerWidth}x${innerHeight}`, dpr: devicePixelRatio,
        scroll: { x: Math.round(scrollX), y: Math.round(scrollY), maxY: Math.max(0, document.documentElement.scrollHeight - innerHeight) },
        iframes: document.querySelectorAll('iframe').length, forms: document.forms.length, lang: document.documentElement.lang, referrer: document.referrer,
        activeElement: document.activeElement ? `${document.activeElement.tagName.toLowerCase()} "${label(document.activeElement)}"` : null };
    },
    riskInfo(a) {
      const el = (a.ref !== undefined || a.selector || a.text) ? resolve(a) : (document.activeElement || document.body);
      const form = el.form || el.closest?.('form');
      const formButtons = form ? deepAll(form, 'button, input[type=submit], input[type=image], [role=button]').filter(visible).map(label).slice(0, 10) : [];
      const payment = !!(form || document).querySelector?.('[autocomplete^="cc-"], input[name*="card" i], input[name*="cvv" i], input[name*="cvc" i], input[id*="card-number" i]');
      const isSubmit = el.type === 'submit' || el.type === 'image' || (el.tagName === 'BUTTON' && (!el.getAttribute('type') || el.getAttribute('type') === 'submit') && !!form);
      return { label: label(el), tag: el.tagName.toLowerCase(), type: el.type || '', isSubmit, inForm: !!form, formButtons, payment, href: el.href || '' };
    },
    marks({ maxChars = 40000 }) {
      const snap = OPS.snapshot({ maxChars, viewportOnly: true });
      const { root } = shadowHost('__agent_marks');
      const colors = ['#7c3aed', '#dc2626', '#2563eb', '#059669', '#d97706', '#db2777'];
      let html = '';
      refs().forEach((el, i) => {
        if (!el || !el.isConnected || !visible(el) || !inViewport(el)) return;
        const r = el.getBoundingClientRect(); const c = colors[i % colors.length];
        html += `<div style="position:fixed;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;border:2px solid ${c};box-sizing:border-box"></div>` +
          `<div style="position:fixed;left:${Math.max(0, r.left)}px;top:${Math.max(0, r.top - 14)}px;background:${c};color:#fff;font:bold 11px/14px monospace;padding:0 3px;border-radius:3px">${i}</div>`;
      });
      root.innerHTML = html;
      return snap;
    },
    marksClear() { document.getElementById('__agent_marks')?.remove(); return { ok: true }; },
    pickStart({ pickId, message }) {
      const { host, root } = shadowHost('__agent_picker');
      root.innerHTML = `<div id=bar style="pointer-events:auto;position:fixed;top:0;left:0;right:0;background:#7c3aed;color:#fff;font:14px system-ui;padding:8px 12px;display:flex;gap:12px;align-items:center;box-shadow:0 2px 8px #0005">
        <span>🤖 <b>Agent asks:</b> <span id=msg></span> — click the element on the page.</span><button id=cancel style="margin-left:auto">Cancel</button></div>
        <div id=box style="position:fixed;border:3px solid #7c3aed;background:#7c3aed22;border-radius:3px;display:none"></div>`;
      root.getElementById('msg').textContent = message || 'Which element do you mean?';
      const box = root.getElementById('box');
      const target = (e) => { const p = e.composedPath(); if (p.includes(host)) return null; return p.find(n => n.nodeType === 1) || null; };
      const move = (e) => { if (!e.isTrusted) return; const el = target(e); if (!el) return; const r = el.getBoundingClientRect(); Object.assign(box.style, { display: 'block', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' }); };
      const block = (e) => { if (!e.isTrusted || !target(e)) return; e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); };
      const done = (payload) => { removeEventListener('mousemove', move, true); for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) removeEventListener(t, block, true); removeEventListener('click', click, true); host.remove(); chrome.runtime.sendMessage({ type: 'picked', pickId, ...payload }); };
      const click = (e) => {
        if (!e.isTrusted) return; const el = target(e); if (!el) return;
        e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
        const ref = addRef(el);
        done({ result: { ref, element: describe(el, ref), selector: cssPath(el), text: clean(el.innerText, 300), tag: el.tagName.toLowerCase() } });
      };
      addEventListener('mousemove', move, true);
      for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) addEventListener(t, block, true);
      addEventListener('click', click, true);
      root.getElementById('cancel').addEventListener('click', (e) => { if (e.isTrusted) done({ cancelled: true }); });
      return { ok: true };
    },
    watchStart({ id, text, textGone, selector, selectorGone }) {
      const W = (globalThis.__agentWatches ||= {});
      W[id]?.disconnect();
      const check = () => OPS.check({ text, textGone, selector, selectorGone });
      if (check()) return { hit: true };
      const mo = new MutationObserver(() => { if (check()) { mo.disconnect(); delete W[id]; chrome.runtime.sendMessage({ type: 'watch-hit', id, detail: { url: location.href } }); } });
      mo.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
      W[id] = mo; return { hit: false };
    },
    watchStop({ id }) { globalThis.__agentWatches?.[id]?.disconnect(); delete globalThis.__agentWatches?.[id]; return { ok: true }; },
    injectCss({ css, id = '__agent_css' }) { let st = document.getElementById(id); if (!st) { st = document.createElement('style'); st.id = id; document.documentElement.appendChild(st); } st.textContent = css; return { ok: true }; },
    storageAll() {
      const dump = (st) => { const o = []; for (let i = 0; i < st.length; i++) { const k = st.key(i); o.push({ name: k, value: st.getItem(k) }); } return o; };
      return { origin: location.origin, localStorage: dump(localStorage), sessionStorage: dump(sessionStorage) };
    },
    storageLoad({ items = [], kind = 'local' }) { const st = kind === 'session' ? sessionStorage : localStorage; items.forEach(i => st.setItem(i.name, i.value)); return { ok: true, count: items.length }; },
    selectorOf(a) { const el = resolve(a); return { selector: cssPath(el), label: label(el) }; },
    iframeRect({ url }) {
      const f = deepAll(document, 'iframe').find(f => f.src === url || (url && f.src && url.startsWith(f.src)));
      if (!f) return null; const r = f.getBoundingClientRect(); const cs = getComputedStyle(f);
      return { x: r.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft), y: r.top + parseFloat(cs.borderTopWidth) + parseFloat(cs.paddingTop) };
    },
  };
  globalThis.__agentOp = (op, a = {}) => {
    const f = OPS[op]; if (!f) return { __error: `unknown page op ${op}` };
    try { return { __ok: f(a) }; } catch (e) { return { __error: String(e.message || e) }; }
  };
})();
