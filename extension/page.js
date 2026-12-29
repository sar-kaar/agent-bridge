// Page-side engine. Injected with chrome.scripting into the extension's ISOLATED world
// (page scripts cannot see or tamper with it). Exposes globalThis.__agentOp(op, args).
(() => {
  if (globalThis.__agentOp) return;
  const SEL = 'a[href],button,input:not([type=hidden]),select,textarea,summary,details,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=option],[role=switch],[role=combobox],[role=textbox],[role=searchbox],[role=slider],[role=spinbutton],[role=treeitem],[contenteditable=""],[contenteditable="true"],[onclick],[tabindex]:not([tabindex="-1"]),label[for],video,audio';
  const TEXT_TAGS = new Set(['P', 'LI', 'TD', 'TH', 'DT', 'DD', 'BLOCKQUOTE', 'PRE', 'FIGCAPTION', 'CAPTION', 'LEGEND']);
  const clean = (s, n = 100) => (s || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const refs = () => (globalThis.__agentRefs ||= [null]);
  const RT = (typeof browser !== 'undefined' && browser.runtime) ? browser.runtime : chrome.runtime;   // Firefox | Chrome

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
  // Text of a <label> with the wrapped control's own content (a <select>'s options, an input's value) left out,
  // so a label like "Language proficiency <select>…</select>" names the control "Language proficiency", not its option soup.
  function labelTextExcluding(root, skip) {
    let out = '';
    for (const node of root.childNodes) {
      if (node === skip) continue;
      if (node.nodeType === 3) out += node.textContent;
      else if (node.nodeType === 1) out += node.contains(skip) ? labelTextExcluding(node, skip) : (node.innerText || node.textContent || '');
    }
    return out;
  }
  function label(el) {
    let n = el.getAttribute('aria-label') || '';
    if (!n && el.getAttribute('aria-labelledby')) n = el.getAttribute('aria-labelledby').split(/\s+/).map(i => { const t = document.getElementById(i); return t ? (t.innerText || t.textContent || '') : ''; }).join(' ');
    if (!n && el.labels && el.labels.length) { const t = labelTextExcluding(el.labels[0], el); n = clean(t) ? t : (el.labels[0].innerText || el.labels[0].textContent || ''); }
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
    if (href && !href.startsWith('javascript')) {
      let h = href; try { const u = new URL(href, location.href); h = u.origin === location.origin ? u.pathname + u.search + u.hash : u.href; } catch {}
      line += ` -> ${clean(h, 300)}`;
    }
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      if (['checkbox', 'radio'].includes(el.type)) line += el.checked ? ' [checked]' : ' [unchecked]';
      else if (el.type === 'file') line += el.files?.length ? ` files=${[...el.files].map(f => f.name).join(',')}` : ' (no file)';
      else if (el.value) line += el.type === 'password' ? ' value=•••' : ` value="${clean(el.value, 60)}"`;
      if (el.required) line += ' [required]';
    }
    if (el.tagName === 'SELECT') {
      const o = [...el.options].map(x => clean(x.text, 40)).filter(Boolean);
      line += ` selected="${[...el.selectedOptions].map(x => clean(x.text, 40)).join(', ')}" options: ${o.slice(0, 15).join(' | ')}${o.length > 15 ? ` | …(+${o.length - 15}, select_option matches any)` : ''}`;
    }
    if (el.type === 'radio' && el.name) line += ` group=${clean(el.name, 40)}`;
    const pop = el.getAttribute('aria-haspopup');
    if (el.tagName !== 'SELECT' && (pop === 'listbox' || pop === 'true' || el.getAttribute('role') === 'combobox')) line += ' [dropdown: use select_option]';
    if (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && el.getAttribute('aria-required') === 'true') line += ' [required]';
    if (el.getAttribute('aria-expanded')) line += ` [expanded=${el.getAttribute('aria-expanded')}]`;
    if (el.getAttribute('aria-checked')) line += ` [checked=${el.getAttribute('aria-checked')}]`;
    if (el.getAttribute('aria-selected') === 'true') line += ' [selected]';
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') line += ' [disabled]';
    const v = el.validity;
    // Mark a field the page considers invalid (bad format, or aria-invalid set by the app after a failed submit) —
    // skip plain "empty required" since [required] already shows that — so an agent reads the problem as text.
    if (el.getAttribute('aria-invalid') === 'true' || (el.willValidate && v && !v.valid && !v.valueMissing)) {
      const m = fieldError(el); line += m ? ` [invalid: "${clean(m, 80)}"]` : ' [invalid]';
    }
    return line;
  }
  // The error text tied to a field: the browser's own constraint message, or the element named by
  // aria-errormessage / aria-describedby when it reads like an error.
  function fieldError(el) {
    let m = (el.validationMessage || '').trim();
    const ids = (el.getAttribute('aria-errormessage') || el.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
    for (const id of ids) {
      const n = document.getElementById(id);
      if (n && visible(n)) { const t = clean(n.innerText || n.textContent, 120); if (t && (el.getAttribute('aria-errormessage') === id || /error|invalid|required|must|valid|please/i.test(t))) { m = t; break; } }
    }
    return m;
  }
  // Visible error/alert banners on the page (role=alert, aria-live, and common error classes), de-duplicated —
  // the "why won't it submit" feedback agents otherwise reach for a screenshot to read.
  // Visually-hidden text for screen readers (1px clipped live regions such as Workday's "page is loaded").
  function srOnly(n) {
    const r = n.getBoundingClientRect(); if (r.width <= 2 || r.height <= 2) return true;
    const s = getComputedStyle(n);
    return /rect\(0(px)?,? 0(px)?,? 0(px)?,? 0(px)?\)/.test(s.clip) || /inset\(50%\)/.test(s.clipPath) || (s.overflow === 'hidden' && r.width <= 4 && r.height <= 4);
  }
  function domClick(el, x, y, double) {
    const o = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, view: window, button: 0 };
    for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) el.dispatchEvent(new (t.startsWith('pointer') ? PointerEvent : MouseEvent)(t, { ...o, buttons: t.endsWith('down') ? 1 : 0 }));
    if (typeof el.focus === 'function') { try { el.focus({ preventScroll: true }); } catch {} }
    el.click();
    if (double) { el.click(); el.dispatchEvent(new MouseEvent('dblclick', { ...o, detail: 2 })); }
  }
  function collectAlerts() {
    const sel = '[role=alert], [aria-live=assertive], .invalid-feedback, .field-error, .form-error, .error-message, .errorMessage, .alert-danger, .alert-error, .Mui-error, [data-error]:not([data-error=""])';
    const seen = new Set(); const msgs = [];
    for (const n of deepAll(document, sel)) {
      if (!visible(n) || srOnly(n) || (n.querySelector && n.querySelector(sel))) continue;   // visible leaves only
      const t = clean(n.innerText || n.textContent, 160);
      if (t && t.length < 200 && !seen.has(t)) { seen.add(t); msgs.push(t); }
      if (msgs.length >= 12) break;
    }
    return msgs;
  }
  // Fuzzy option matching: exact value/text, then case/punctuation-insensitive, prefix, contains either way, word overlap.
  function bestOption(cands, want, strict) {
    const n = (x) => String(x ?? '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9+#]+/g, ' ').trim();
    const w = n(want); if (!w && want !== '') return null;
    const tests = [
      c => c.value === String(want) || c.text === String(want),
      c => n(c.text) === w || n(c.value) === w,
      c => n(c.text).startsWith(w),
      c => w.length > 1 && n(c.text).includes(w),
      c => n(c.text).length > 1 && w.includes(n(c.text)),
    ];
    for (const t of tests) { const hit = cands.find(c => n(c.text) && t(c)); if (hit) return hit; }
    if (strict) return null;
    const ws = new Set(w.split(' ').filter(x => x.length > 2));
    let best = null, score = 0;
    for (const c of cands) { const k = n(c.text).split(' ').filter(x => ws.has(x)).length; if (k > score) { score = k; best = c; } }
    return score ? best : null;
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
      const alerts = collectAlerts();
      const alertBlock = alerts.length ? '\n\n⚠ errors/alerts shown on the page:\n' + alerts.map(a => '  • ' + a).join('\n') : '';
      return { url: location.href, title: document.title, scroll: `${Math.round(scrollY)}/${Math.max(0, document.documentElement.scrollHeight - innerHeight)}`,
        viewport: `${innerWidth}x${innerHeight}`, text: out.join('\n') + (truncated ? '\n… (truncated: raise maxChars, use viewportOnly, find, or scroll)' : '') + alertBlock };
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
      const root = el.getRootNode(); const efp = root.elementFromPoint ? root : document;
      const mine = (h) => h && (h === el || el.contains(h) || h.contains(el) || (h.shadowRoot && h.shadowRoot.contains(el)));
      const name = (h) => `${h.tagName.toLowerCase()}${h.id ? '#' + h.id : ''}.${[...h.classList].slice(0, 2).join('.')} "${clean(h.innerText, 40)}"`;
      // Try the geometric centre, then a grid of points inside the element's box, so a sticky
      // header/sidebar/overlay over the centre sends the click to a real part of the element, not the overlay.
      const scan = () => {
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) return { blocked: efp.elementFromPoint(r.left, r.top) };
        const fx = [0.5, 0.25, 0.75, 0.12, 0.88], fy = [0.5, 0.3, 0.7, 0.15, 0.85];
        let blocker = null;
        for (const py of fy) for (const px of fx) {
          const x = r.left + r.width * px, y = r.top + r.height * py;
          if (x < 1 || y < 1 || x > innerWidth - 1 || y > innerHeight - 1) continue;
          const h = efp.elementFromPoint(x, y);
          if (mine(h)) return { x, y };
          blocker = blocker || h;
        }
        return { blocked: blocker };
      };
      let res = scan();
      // A sticky top/bottom bar over the centre is often cleared by aligning to the opposite edge.
      if (res.blocked) { el.scrollIntoView({ block: 'start', behavior: 'instant' }); scrollBy(0, -90); res = scan(); }
      if (res.blocked) { el.scrollIntoView({ block: 'end', behavior: 'instant' }); res = scan(); }
      const r = el.getBoundingClientRect();
      const hidden = document.visibilityState === 'hidden';
      if (res.blocked) return { x: r.left + r.width / 2, y: r.top + r.height / 2, covered: res.blocked ? name(res.blocked) : null, tag: el.tagName, type: el.type || '', rect: rectOf(el), hidden };
      return { x: res.x, y: res.y, covered: null, tag: el.tagName, type: el.type || '', rect: rectOf(el), hidden };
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
      if (el.tagName !== 'SELECT') return { custom: true };
      const want = Array.isArray(a.values) ? a.values : [a.value];
      const opts = [...el.options];
      const picked = want.map(v => bestOption(opts.map(o => ({ o, text: clean(o.text), value: o.value })), v)?.o);
      if (picked.some(o => !o)) throw new Error(`no option like "${want.join('", "')}". Options: ` + opts.map(o => clean(o.text)).join(' | '));
      if (el.multiple) { opts.forEach(o => { o.selected = picked.includes(o); }); }
      else { // native setter so React/Vue controlled <select>s register the change (plain el.value= is ignored by their value tracker)
        const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
        if (set) set.call(el, picked[0].value); else el.value = picked[0].value;
      }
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
      return { url: location.href, title: document.title, text: (el?.innerText || el?.textContent || '').slice(0, a.maxChars || 20000) };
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
    captcha() {
      // Report CAPTCHA state factually so agents stop guessing from screenshots: present? and is it a VISIBLE
      // challenge the user must solve, or invisible/passive (nothing to do)? Reporting only — never solves/bypasses.
      const vis = (el) => { if (!el) return false; if (el.closest && el.closest('.grecaptcha-badge')) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 8 && r.height > 8 && s.visibility !== 'hidden' && s.display !== 'none' && +s.opacity !== 0 && el.offsetParent !== null; };
      const scripts = [...document.querySelectorAll('script[src]')].map(s => s.src);
      const found = [];
      const add = (provider, frameSel, widgetSel, scriptRe) => {
        const frames = deepAll(document, frameSel);
        const widgets = widgetSel ? deepAll(document, widgetSel) : [];
        const scriptLoaded = scripts.some(s => scriptRe.test(s));
        if (!frames.length && !widgets.length && !scriptLoaded) return;
        found.push({ provider, frames: frames.length, widgets: widgets.length, scriptLoaded, visibleChallenge: frames.some(vis) || widgets.some(vis) });
      };
      add('hCaptcha', 'iframe[src*="hcaptcha.com"]', '.h-captcha,[data-hcaptcha-widget-id]', /hcaptcha\.com/);
      add('reCAPTCHA', 'iframe[src*="/recaptcha/"]', '.g-recaptcha', /recaptcha|gstatic\.com\/recaptcha/);
      add('Turnstile', 'iframe[src*="challenges.cloudflare.com"]', '.cf-turnstile', /challenges\.cloudflare\.com/);
      if (!found.length) return { present: false, visibleChallenge: false, providers: [], summary: 'No CAPTCHA detected on this page. Submit/continue normally.' };
      const anyVisible = found.some(f => f.visibleChallenge);
      const names = found.map(f => f.provider).join(', ');
      const summary = anyVisible
        ? `VISIBLE CAPTCHA challenge present (${names}). The USER must solve it in the browser — you cannot and must not solve or bypass it; hand off and wait.`
        : `CAPTCHA present but INVISIBLE/passive (${names}): no challenge is shown and there is nothing to solve. Submit/continue normally — do NOT tell the user to solve a captcha unless one actually becomes visible.`;
      return { present: true, visibleChallenge: anyVisible, providers: found, summary };
    },
    findOption({ value, strict }) {
      // options of an open custom dropdown / listbox / menu (Workday, React-Select, MUI, Greenhouse…)
      const sel = '[role=option], [role=menuitemradio], [role=menuitem], [role=treeitem], [data-automation-id=promptOption], [data-automation-id*=menuItem], .select__option, [class*="option" i][id*="option" i], li[data-value], ul[role=listbox] > li';
      // selected-value pills (Workday "selectedItem") are role=option too but are not choices
      const els = deepAll(document, sel).filter(e => visible(e) || (e.closest('[role=listbox]') && e.closest('[role=listbox]').getClientRects().length && e.getClientRects().length))
        .filter(e => !/^(selectedItem|DELETE_charm)$/.test(e.getAttribute('data-automation-id') || '') && !e.closest('[data-automation-id=selectedItemList]'));
      if (!els.length) return { open: false };
      const otext = (e) => e.innerText || e.getAttribute('aria-label') || e.textContent || '';
      const hit = bestOption(els.map(e => ({ o: e, text: clean(otext(e), 120), value: e.getAttribute('data-value') || '' })), value, strict);
      if (!hit) return { open: true, options: els.slice(0, 40).map(e => clean(otext(e), 60)).filter(Boolean) };
      const o = hit.o, exact = clean(otext(o), 120).toLowerCase() === String(value).trim().toLowerCase();
      // a category that opens a sub-list (Workday "side charm", menus with aria-haspopup)
      const submenu = !!(o.querySelector('[data-uxi-multiselectlistitem-hassidecharm=true]') || /true|menu|listbox/.test(o.getAttribute('aria-haspopup') || ''));
      return { open: true, ref: addRef(o), text: hit.text, exact, submenu };
    },
    // Virtualized option lists (Workday, react-window/react-virtualized) only render the rows in view: scroll the
    // open list so the next rows get rendered. Returns moved:false at the end.
    scrollOptions({ reset }) {
      const opt = deepAll(document, '[role=option], [data-automation-id=promptOption], [data-automation-id*=menuItem]').find(e => !e.closest('[data-automation-id=selectedItemList]'));
      let box = opt && opt.parentElement;
      while (box && box !== document.body && !(box.scrollHeight > box.clientHeight + 2 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
      if (!box || box === document.body) return { moved: false, none: true };
      if (reset) { box.scrollTop = 0; box.dispatchEvent(new Event('scroll')); return { moved: true }; }
      const before = box.scrollTop, step = Math.max(box.clientHeight, (opt.getBoundingClientRect().height || 32) * 3);
      box.scrollTop = before + step; box.dispatchEvent(new Event('scroll'));
      return { moved: box.scrollTop > before };
    },
    check({ text, textGone, selector, selectorGone, urlContains }) {
      const norm = (x) => String(x || '').toLowerCase().replace(/\s+/g, ' ');
      let body = document.body?.innerText || document.body?.textContent || '';
      if (text || textGone) for (const h of deepAll(document, '*')) if (h.shadowRoot) body += ' ' + (h.shadowRoot.textContent || '');
      body = norm(body);
      const has = (t) => body.includes(norm(t).trim());
      return (!text || has(text)) && (!textGone || !has(textGone))
        && (!selector || deepAll(document, selector).some(visible)) && (!selectorGone || !deepAll(document, selectorGone).some(visible))
        && (!urlContains || location.href.includes(urlContains));
    },
    mark(a) { const el = resolve(a); el.setAttribute('data-agent-pick', a.nonce); return { tag: el.tagName, type: el.type || '' }; },
    jsClick(a) {
      const el = resolve(a); el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      domClick(el, r.left + r.width / 2, r.top + r.height / 2, a.double); return { ok: true };
    },
    jsClickAt({ x, y, double }) {
      const el = document.elementFromPoint(x, y); if (!el) throw new Error(`nothing at ${x},${y}`);
      domClick(el, x, y, double); return { tag: el.tagName };
    },
    visibility() { return { hidden: document.visibilityState === 'hidden' }; },
    // Hidden (background) tabs get no trusted input from Chrome, so these emulate it in the DOM: the events JS
    // handlers listen for, plus the browser's default action where one matters (Enter submits, Backspace deletes…).
    jsHover(a) {
      const el = resolve(a); el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect(); const o = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, view: window };
      for (const t of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']) el.dispatchEvent(new (t.startsWith('pointer') ? PointerEvent : MouseEvent)(t, { ...o, bubbles: !t.endsWith('enter') }));
      return { x: o.clientX, y: o.clientY };
    },
    jsKey({ key, mods = 0, repeat = 1 }) {
      let el = document.activeElement || document.body;
      while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
      const keyName = key === 'Space' ? ' ' : key;
      const codes = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, PageUp: 33, PageDown: 34, Space: 32 };
      const code = codes[key] || (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
      const o = { key: keyName, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, keyCode: code, which: code, bubbles: true, cancelable: true, composed: true,
        altKey: !!(mods & 1), ctrlKey: !!(mods & 2), metaKey: !!(mods & 4), shiftKey: !!(mods & 8) };
      const editable = (n) => n && (n.isContentEditable || (n.tagName === 'TEXTAREA') || (n.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color'].includes(n.type)));
      const done = [];
      for (let i = 0; i < repeat; i++) {
        const go = el.dispatchEvent(new KeyboardEvent('keydown', o));
        if (go && key.length === 1 && !(mods & 6)) el.dispatchEvent(new KeyboardEvent('keypress', { ...o, charCode: keyName.charCodeAt(0) }));
        if (go) {
          if (key === 'Enter') {
            if (el.tagName === 'TEXTAREA' || el.isContentEditable) document.execCommand('insertText', false, '\n');
            else if (el.tagName === 'INPUT' && el.form) { const sb = el.form.querySelector('[type=submit],button:not([type])'); el.form.requestSubmit ? el.form.requestSubmit(sb || undefined) : el.form.submit(); done.push('submitted the form'); }
            else if (['A', 'BUTTON'].includes(el.tagName) || el.getAttribute('role') === 'button') { el.click(); done.push('activated the focused element'); }
          } else if (key === 'Space' && !editable(el) && (['BUTTON', 'SUMMARY'].includes(el.tagName) || ['checkbox', 'radio'].includes(el.type) || /button|checkbox|switch|radio|tab|option/.test(el.getAttribute('role') || ''))) { el.click(); done.push('activated the focused element'); }
          else if ((key === 'Backspace' || key === 'Delete') && editable(el)) document.execCommand(key === 'Backspace' ? 'delete' : 'forwardDelete');
          else if (key === 'a' && (mods & 6) && editable(el)) { if (el.select) el.select(); else document.execCommand('selectAll'); }
          else if (key === 'Tab') {
            const f = [...document.querySelectorAll('a[href],button,input,select,textarea,[tabindex]:not([tabindex="-1"]),[contenteditable=true]')].filter(n => !n.disabled && visible(n));
            const idx = f.indexOf(el); const nx = f[(idx + ((mods & 8) ? -1 : 1) + f.length) % f.length]; if (nx) { nx.focus(); el = nx; done.push('moved focus'); }
          } else if (key.length === 1 && !(mods & 6) && editable(el)) document.execCommand('insertText', false, keyName);
        }
        el.dispatchEvent(new KeyboardEvent('keyup', o));
      }
      return { target: el.tagName.toLowerCase() + (el.id ? '#' + el.id : ''), done: [...new Set(done)] };
    },
    // ms since the DOM last changed (observer installed on first call). The polling loop lives in the background
    // script: page timers in a hidden tab are throttled (to once a minute after a while), so it can't run here.
    domAge() {
      if (!globalThis.__abMO) { globalThis.__abLast = Date.now(); globalThis.__abMO = new MutationObserver(() => { globalThis.__abLast = Date.now(); }); globalThis.__abMO.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true }); return 0; }
      return Date.now() - globalThis.__abLast;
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
      const div = (css) => { const d = document.createElement('div'); d.style.cssText = css; return d; };
      refs().forEach((el, i) => {
        if (!el || !el.isConnected || !visible(el) || !inViewport(el)) return;
        const r = el.getBoundingClientRect(); const c = colors[i % colors.length];
        root.appendChild(div(`position:fixed;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;border:2px solid ${c};box-sizing:border-box`));
        const tag = div(`position:fixed;left:${Math.max(0, r.left)}px;top:${Math.max(0, r.top - 14)}px;background:${c};color:#fff;font:bold 11px/14px monospace;padding:0 3px;border-radius:3px`);
        tag.textContent = String(i); root.appendChild(tag);
      });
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
      const done = (payload) => { removeEventListener('mousemove', move, true); for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) removeEventListener(t, block, true); removeEventListener('click', click, true); host.remove(); RT.sendMessage({ type: 'picked', pickId, ...payload }); };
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
      const mo = new MutationObserver(() => { if (check()) { mo.disconnect(); delete W[id]; RT.sendMessage({ type: 'watch-hit', id, detail: { url: location.href } }); } });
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
    // ---- input without a debugger (Firefox / Tor Browser). Chrome uses trusted CDP input instead. ----
    synthClick(a) {
      const el = resolve(a); el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const o = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: a.button === 'right' ? 2 : a.button === 'middle' ? 1 : 0, view: window,
        ctrlKey: !!a.modifiers?.includes('Control'), shiftKey: !!a.modifiers?.includes('Shift'), altKey: !!a.modifiers?.includes('Alt'), metaKey: !!a.modifiers?.includes('Meta') };
      const P = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
      for (const t of ['pointerover', 'pointerenter']) el.dispatchEvent(new P(t, o));
      el.dispatchEvent(new MouseEvent('mouseover', o));
      el.dispatchEvent(new P('pointerdown', o)); el.dispatchEvent(new MouseEvent('mousedown', o));
      if (typeof el.focus === 'function') el.focus();
      el.dispatchEvent(new P('pointerup', o)); el.dispatchEvent(new MouseEvent('mouseup', o));
      if (o.button === 2) el.dispatchEvent(new MouseEvent('contextmenu', o)); else el.click();
      if (a.double) { el.click(); el.dispatchEvent(new MouseEvent('dblclick', o)); }
      return { tag: el.tagName, label: label(el) };
    },
    synthHover(a) {
      const el = resolve(a); el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect(); const o = { bubbles: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, view: window };
      const P = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
      for (const t of ['pointerover', 'pointerenter', 'pointermove']) el.dispatchEvent(new P(t, o));
      for (const t of ['mouseover', 'mouseenter', 'mousemove']) el.dispatchEvent(new MouseEvent(t, o));
      return { tag: el.tagName, label: label(el) };
    },
    fill(a) {
      let el = (a.ref !== undefined || a.selector || a.text) ? resolve(a) : document.activeElement;
      if (el?.tagName === 'LABEL' && el.control) el = el.control;
      if (!el || el === document.body) throw new Error('no target and nothing focused');
      el.scrollIntoView({ block: 'center', behavior: 'instant' }); el.focus();
      const text = String(a.value ?? '');
      if (el.isContentEditable) {
        if (a.clear !== false) { const rg = document.createRange(); rg.selectNodeContents(el); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(rg); }
        if (!document.execCommand('insertText', false, text)) el.textContent = (a.clear !== false ? '' : el.textContent) + text;
      } else {
        if (a.clear !== false && typeof el.select === 'function') el.select();
        const ok = document.execCommand('insertText', false, text);
        if (!ok || (a.clear !== false && el.value !== text && !String(el.value ?? '').endsWith(text))) {
          const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const set = Object.getOwnPropertyDescriptor(proto, 'value').set;
          set.call(el, a.clear !== false ? text : el.value + text);
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
        }
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return { tag: el.tagName, label: label(el), value: el.type === 'password' ? '•••' : clean(el.value ?? el.textContent, 120) };
    },
    key({ key = 'Enter', repeat = 1 }) {
      const parts = key.split('+'); const k = parts.pop(); const mod = (m) => parts.includes(m);
      for (let i = 0; i < repeat; i++) {
        const el = document.activeElement || document.body;
        const o = { key: k, code: k.length === 1 ? 'Key' + k.toUpperCase() : k, bubbles: true, cancelable: true, composed: true, ctrlKey: mod('Control'), shiftKey: mod('Shift'), altKey: mod('Alt'), metaKey: mod('Meta') };
        const go = el.dispatchEvent(new KeyboardEvent('keydown', o));
        if (k.length === 1 && !o.ctrlKey && !o.metaKey) { el.dispatchEvent(new KeyboardEvent('keypress', o)); if (go) document.execCommand('insertText', false, k); }
        if (go && k === 'Enter' && el.form && el.tagName === 'INPUT') { if (el.form.requestSubmit) el.form.requestSubmit(); else el.form.submit(); }
        if (go && k === 'Tab') { const f = deepAll(document, 'a[href],button,input,select,textarea,[tabindex]:not([tabindex="-1"])').filter(visible); const n = f[(f.indexOf(el) + (o.shiftKey ? -1 : 1) + f.length) % f.length]; n?.focus(); }
        if (go && k === 'Escape') el.blur?.();
        el.dispatchEvent(new KeyboardEvent('keyup', o));
      }
      return { key, focused: describe(document.activeElement || document.body, addRef(document.activeElement || document.body)) };
    },
    // <dev-only> (removed from the addons.mozilla.org build: runs agent-supplied code)
    pageEval({ expression, fn, ref, selector, text }) {
      // Firefox: run in the PAGE's JS world through the Xray wrapper; fall back to the isolated world.
      const el = (ref !== undefined || selector || text) ? resolve({ ref, selector, text }) : null;
      const src = fn ? `(${fn})` : `(el) => (${expression})`;
      const W = window.wrappedJSObject;
      const toPlain = (v) => { try { return v === undefined ? 'undefined' : JSON.parse(JSON.stringify(v)); } catch { return String(v); } };
      const run = async (f) => toPlain(await f);
      if (W && typeof W.eval === 'function') {
        try { const f = W.eval(src); return run(el ? f(el.wrappedJSObject || el) : f()); } catch (e) { if (!/content security|CSP|call to eval/i.test(String(e))) throw e; }
      }
      return run((0, eval)(src)(el));   // CSP-blocked page eval: isolated world (DOM access, no page variables)
    },
    // </dev-only>
    async pageFetch({ url, method = 'GET', headers = {}, body, credentials = 'include', maxChars = 30000 }) {
      const f = typeof content !== 'undefined' && content.fetch ? content.fetch.bind(content) : fetch;   // content.fetch = page origin in Firefox
      const r = await f(url, { method, headers, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)), credentials });
      const t = await r.text(); const h = {}; r.headers.forEach((v, k) => { h[k] = v; });
      return { status: r.status, url: r.url, headers: h, body: t.length > maxChars ? t.slice(0, maxChars) + `\n…(${t.length} chars)` : t };
    },
    dialogs({ mode = 'accept', promptText = '', manual = false }) {
      // Firefox: replace alert/confirm/prompt in the page so they never block the agent; log what they said.
      // manual: put the page's own functions back, so the user gets real dialogs again.
      const W = window.wrappedJSObject; if (!W || typeof exportFunction !== 'function') return { ok: false };
      const log = (globalThis.__agentDialogs ||= []); const st = (globalThis.__agentDialogHook ||= { orig: null, mine: null });
      if (st.orig) { for (const k of Object.keys(st.orig)) if (W[k] === st.mine[k]) W[k] = st.orig[k]; st.orig = null; }
      if (manual) return { ok: true };
      const mk = (type) => exportFunction((msg, def) => {
        const yes = mode === 'accept'; const v = type === 'confirm' ? yes : type === 'prompt' ? (yes ? promptText || String(def ?? '') : null) : undefined;
        log.push({ type, message: String(msg ?? ''), answered: type === 'alert' || yes ? 'OK' : 'Cancel', t: Date.now() }); return v;
      }, W);
      st.orig = { alert: W.alert, confirm: W.confirm, prompt: W.prompt };
      W.alert = mk('alert'); W.confirm = mk('confirm'); W.prompt = mk('prompt'); st.mine = { alert: W.alert, confirm: W.confirm, prompt: W.prompt };
      return { ok: true };
    },
    dialogLog({ clear, fresh }) {   // fresh: only what no action result has reported yet
      const l = (globalThis.__agentDialogs ||= []); const out = l.filter(d => !fresh || !d.seen).map(({ seen, ...d }) => d);
      for (const d of l) d.seen = true; if (clear) l.length = 0; return out;
    },
    iframeRect({ url }) {
      const f = deepAll(document, 'iframe').find(f => f.src === url || (url && f.src && url.startsWith(f.src)));
      if (!f) return null; const r = f.getBoundingClientRect(); const cs = getComputedStyle(f);
      return { x: r.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft), y: r.top + parseFloat(cs.borderTopWidth) + parseFloat(cs.paddingTop) };
    },
  };
  globalThis.__agentOp = (op, a = {}) => {
    const f = OPS[op]; if (!f) return { __error: `unknown page op ${op}` };
    try { const v = f(a); return v && typeof v.then === 'function' ? v.then(x => ({ __ok: x }), e => ({ __error: String(e?.message || e) })) : { __ok: v }; }
    catch (e) { return { __error: String(e.message || e) }; }
  };
})();
