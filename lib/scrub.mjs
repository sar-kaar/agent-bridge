const REDACT = '[REDACTED:';

// Shannon entropy per character: random tokens/session ids score high, words and identifiers low.
function entropy(str) { const f = {}; for (const c of str) f[c] = (f[c] || 0) + 1; let h = 0; for (const n of Object.values(f)) { const p = n / str.length; h -= p * Math.log2(p); } return h; }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// names that carry a session / auth / csrf / otp value, incl. site cookies such as INDEED_CSRF_TOKEN, JSESSIONID, CTK
const SENSITIVE_NAME = '(?:[\\w.-]*(?:sess(?:ion)?(?:[_-]?id)?|sid|csrf|xsrf|token|secret|passw(?:or)?d|pwd|otp|passcode|api[_-]?key|auth|credential|signature|ticket|jwt|ctk|ppid|sock)[\\w.-]*)';

// Source code such as `sid = re.sub(...)` or `if not sid: sys.exit(0)`: the value is a function call, not a secret.
// Deliberately narrow: unquoted, callee made of letters only, a closing ")" or an open "(" at line end, plain first argument,
// and no secret-looking literal in the arguments. strict (header lines): no quoted text in the arguments at all.
const CALL = /^(?:(?:await|new)[ \t]+)?[A-Za-z_$]{2,40}(?:\.[A-Za-z_$]{1,40}){0,5}\((?:\d{1,4}(?!\w)|[A-Za-z_$.()[\]{}]*(?!\w))/;
const CODE_WORDS = /\b(?:base64|b(?:16|32|64)(?:en|de)code|sha(?:1|256|384|512)|md5|uuid[1457]|utf8)\b/g;
function isCall(string, start, strict = false) {
  const line = string.slice(start, start + 2000).split(/[\r\n]/, 1)[0].replace(CODE_WORDS, 'xx');
  if (!CALL.test(line) || !(line.includes(')') || /[([{]\s*$/.test(line))) return false;
  if (/^\S*=/.test(line)) return false;                                         // f(password=...): a nested value would slip through
  if (/(?=[A-Za-z_]*\d)(?=\d*[A-Za-z_])[A-Za-z0-9_]{6,}/.test(line)) return false;   // anything token-like on the line
  if (strict && /["'`]/.test(line)) return false;
  return !/["'`](?=[^"'`]*\d)[\w.~+\/=-]{8,}["'`]/.test(line);
}

// Two more code shapes: `if token: return x` and `token = self.token` / `this.token` / `process.env.TOKEN` (a name, not a value).
const REF = /^(?:self|this|process\.env)(?:\.[A-Za-z_$]{1,40}){1,4}(?=[\s;,)\]}]|$)/;
function isCode(string, at, start, strict = false) {
  const rest = string.slice(start, start + 300).split(/[\r\n]/, 1)[0];
  if (strict) return isCall(string, start, true) || /^[\s;,)\]}]*$/.test(rest.replace(REF, '')) && REF.test(rest);
  const before = string.slice(string.lastIndexOf('\n', at - 1) + 1, at);
  if (/^\s*(?:if|elif|while)\b/.test(before) && /^(?:return|raise|continue|break)(?=[\s;]|$)/.test(rest)) return true;
  return REF.test(rest) || isCall(string, start);
}

// Each entry replaces a secret or personal-data match and records its kind.
// Optional 3rd item: fn(match, ...groups) -> replacement string, or null to leave the match alone (no hit).
const PATTERNS = [
  ['private_key', /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g],
  ['authorization', /\bAuthorization\s*:\s*[^\r\n]+/gi],
  ['cookie', /\b(?:Cookie|Set-Cookie)\s*:\s*[^\r\n]+/gi],
  ['bearer', /\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi],
  ['assignment', /\b(password|passwd|secret|api_key|apikey|token)\s*[:=]\s*([^\s&,;]+)/gi, (m, name, val, at, str) => (/^\[REDACTED/.test(val) || isCode(str, at, at + m.length - val.length) ? null : `${name}${m.match(/\s*[:=]\s*/)?.[0] ?? '='}${REDACT}assignment]`)],
  // header lines whose NAME says secret (X-Auth-Token:, X-CSRF-Token:, X-Api-Key:, ...): redact the value
  ['secret_header', new RegExp('^([ \\t]*[\\w-]*(?:token|api-?key|auth|csrf|xsrf|session|secret|signature)[\\w-]*[ \\t]*:[ \\t]*)([^\\r\\n]+)$', 'gim'), (m, pre, val, at, str) => (/^\[REDACTED:/.test(val) || isCode(str, at, at + pre.length, true) ? null : `${pre}${REDACT}secret_header]`)],
  // name=value / name: value / "name":"value" where the name says session/csrf/token/otp/password: keep the name, redact the value
  ['session_value', new RegExp('(["\']?\\b' + SENSITIVE_NAME + '["\']?[ \\t]*[:=][ \\t]*["\']?)([^\\s"\'&,;}\\])]{6,})', 'gi'), (m, pre, val, at, str) => (/^\[REDACTED:/.test(val) || (!/["']$/.test(pre) && isCode(str, at, at + pre.length)) ? null : `${pre}${REDACT}session_value]`)],
  // secrets in URL query strings: ?code=..&state=..&sid=..&access_token=..
  ['url_param', /([?&](?:code|state|token|sid|session(?:id)?|access_token|id_token|refresh_token|api_?key|key|auth|signature|sig|csrf\w*|ticket|otp|nonce)=)([^&\s#"']{4,})/gi, (m, pre, val) => (/^\[REDACTED:/.test(val) ? null : `${pre}${REDACT}url_param]`)],
  // one-time codes in prose: "your verification code is 123456", "OTP: 4821"
  ['otp', /\b((?:otp|verification code|security code|one[- ]time (?:code|password)|passcode|2fa code|login code)\b[^\d\n]{0,25})(\d{4,8})\b/gi, (m, pre) => `${pre}${REDACT}otp]`],
  ['url_credentials', /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@:]+):([^\s/@]+)(@)/gi],
  ['openai_key', /\bsk-(?:or-v1-)?[A-Za-z0-9_-]{16,}\b/g],
  ['live_key', /\b(?:sk|rk)_live_[A-Za-z0-9_-]{8,}\b/g],
  ['nvapi_key', /\bnvapi-[A-Za-z0-9_-]{12,}\b/g],
  ['gsk_key', /\bgsk_[A-Za-z0-9_-]{12,}\b/g],
  ['google_api_key', /\bAIza[A-Za-z0-9_-]{30,}\b/g],
  ['aq_key', /\bAQ\.[A-Za-z0-9_-]{30,}\b/g],
  ['github_token', /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g],
  ['github_pat', /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g],
  ['huggingface_token', /\bhf_[A-Za-z0-9]{20,}\b/g],
  ['slack_token', /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g],
  ['gitlab_token', /\bglpat-[A-Za-z0-9_-]{20,}\b/g],
  ['aws_access_key', /\bAKIA[0-9A-Z]{16}\b/g],
  ['jwt', /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g],
  ['email', /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi],
  ['phone', /(?<![A-Za-z0-9])\+(?=(?:\d[ -]?){10,15}(?!\d))(?:\d[ -]?){9,14}\d(?!\d)/g],
  // last resort: any long random-looking blob (opaque session ids, hex/base64 tokens). Needs 32+ chars, a digit, a letter, high entropy; UUIDs and plain words are left alone.
  ['opaque_token', /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])/g, (m) => (/\d/.test(m) && /[A-Za-z]/.test(m) && !UUID.test(m) && !/^\[?REDACTED/.test(m) && entropy(m) >= 3.5 ? `${REDACT}opaque_token]` : null)],
];

export function scrub(input) {
  let text = String(input);
  const hits = [];
  for (const [kind, pattern, fn] of PATTERNS) {
    pattern.lastIndex = 0;
    text = text.replace(pattern, (...args) => {
      const full = args[0];
      if (fn) { const out = fn(...args); if (out === null) return full; hits.push(kind); return out; }
      hits.push(kind);
      if (kind === 'assignment') return `${args[1]}${full.match(/\s*[:=]\s*/)?.[0] ?? '='}${REDACT}${kind}]`;
      if (kind === 'url_credentials') return `${args[1]}${REDACT}${kind}]@`;
      if (kind === 'authorization') return `${full.slice(0, full.indexOf(':') + 1)} ${REDACT}${kind}]`;
      if (kind === 'cookie') return `${full.slice(0, full.indexOf(':') + 1)} ${REDACT}${kind}]`;
      return `${REDACT}${kind}]`;
    });
  }
  return { text, hits };
}

export function scrubDeep(value) {
  const hits = [];
  function visit(item) {
    if (typeof item === 'string') {
      const result = scrub(item);
      hits.push(...result.hits);
      return result.text;
    }
    if (Array.isArray(item)) return item.map(visit);
    if (item && typeof item === 'object') {
      const result = {};
      for (const [key, child] of Object.entries(item)) result[key] = visit(child);
      return result;
    }
    return item;
  }
  return { value: visit(value), hits };
}

export function hasSecrets(text) {
  return scrub(text).hits.length > 0;
}
