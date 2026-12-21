const REDACT = '[REDACTED:';

// Each entry replaces a secret or personal-data match and records its kind.
const PATTERNS = [
  ['private_key', /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g],
  ['authorization', /\bAuthorization\s*:\s*[^\r\n]+/gi],
  ['cookie', /\b(?:Cookie|Set-Cookie)\s*:\s*[^\r\n]+/gi],
  ['bearer', /\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi],
  ['assignment', /\b(password|passwd|secret|api_key|apikey|token)\s*[:=]\s*([^\s&,;]+)/gi],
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
];

export function scrub(input) {
  let text = String(input);
  const hits = [];
  for (const [kind, pattern] of PATTERNS) {
    pattern.lastIndex = 0;
    text = text.replace(pattern, (...args) => {
      const full = args[0];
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
