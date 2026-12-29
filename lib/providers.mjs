// Agent Bridge — LLM provider registry + router with fallback, and recon-API helpers.
//
// Separate, opt-in layer. UNLIKE the orchestrator (which never touches credentials), this module
// DOES read API keys — on purpose — so one agent can route an LLM call across many free providers
// and fall back automatically when a key is rate-limited or hits its daily cap. Keys are read from
// a keyfile (default ~/tools/api, "name=value" lines) or the environment, and are NEVER logged,
// returned to the model, or written to the usage ledger.
//
// Focus: VAPT / offensive / defensive / bug-bounty. Each model is tagged with what it is good for
// and whether it tends to refuse security content, so the right task goes to the right provider.
import fs from 'node:fs';
import path from 'node:path';
import { scrub } from './scrub.mjs';
import { STATE, writeJson, readJson } from './state.mjs';
import { block, unblock, blocked, lease, classifyLimit, fingerprint, learnedCap, foundModels, saveModels, allLimits, human } from './limits.mjs';
// Outbound privacy: every prompt is scrubbed of secrets/PII before it reaches an external model (AGENT_BRIDGE_NO_SCRUB=1 disables).
const NO_SCRUB = process.env.AGENT_BRIDGE_NO_SCRUB === '1';
const scrubMsgs = (msgs) => NO_SCRUB ? msgs : msgs.map(m => typeof m.content === 'string' ? { ...m, content: scrub(m.content).text } : m);

const HOME = process.env.HOME;
export const KEYFILE = process.env.AGENT_BRIDGE_PROVIDERS_FILE || path.join(HOME, 'tools', 'api');
const LEDGER = process.env.AGENT_BRIDGE_USAGE_FILE || path.join(STATE, 'provider-usage.json');

// ---------- keys ----------
let _keys = null, _keysAt = 0;
function keys() {
  let at = 0; try { at = fs.statSync(KEYFILE).mtimeMs; } catch {}
  if (_keys && at === _keysAt) return _keys;   // re-read when the file changes: a new key works without a restart
  _keysAt = at;
  _keys = {};
  try {
    for (const line of fs.readFileSync(KEYFILE, 'utf8').split('\n')) {
      const m = /^([a-z][a-z0-9_]*)=(.+)$/.exec(line.trim());
      if (m) _keys[m[1]] = m[2];
    }
  } catch {}
  // env overrides / fills gaps (AGENT_BRIDGE_KEY_GROQ=...)
  for (const [k, v] of Object.entries(process.env))
    if (k.startsWith('AGENT_BRIDGE_KEY_') && v) _keys[k.slice(17).toLowerCase()] = v;
  return _keys;
}
const haveKey = (name) => !!keys()[name];

// ---------- registry ----------
// daily/rpm are FREE-TIER ESTIMATES (they drift; runtime health + the ledger are the real source of
// truth). models: id + tags, tried IN ORDER — a retired/unavailable model (404/410/402) falls through to
// the next one before the provider is given up. tags: fast | coding | reasoning | long | vision | tool.
// sec: how much the provider refuses offensive/security content (low = rarely, high = often).
// off: a reason string = known broken (billing / bad key / no credits). Routing skips it; pinning
// `provider` still tries it, and `llm_health` re-tests it. Remove `off` once the account is fixed.
// Live-verified with a real chat call on 2026-12-18 (not just /models).
// This file is the ONE source of truth for llm_complete; ~/tools/providers.json is documentation only.
export const PROVIDERS = {
  cerebras: {
    label: 'Cerebras', auth: 'bearer', key: 'cerebras',
    base: 'https://api.cerebras.ai/v1', chat: '/chat/completions', list: '/models',
    rpm: 30, daily_req: 14400, daily_tokens: 1_000_000, sec: 'medium',
    models: [
      { id: 'gpt-oss-120b', tags: ['fast', 'reasoning', 'tool'] },
      { id: 'qwen-3.8-27b', tags: ['fast', 'coding'] },
      { id: 'inkling-2-small', tags: ['fast'] },
    ],
    note: 'WORKS. Fastest tokens/sec of the free tier — interactive triage and big recon dumps.',
  },
  groq: {
    label: 'Groq', auth: 'bearer', key: 'groq',
    base: 'https://api.groq.com/openai/v1', chat: '/chat/completions', list: '/models',
    rpm: 30, daily_req: 14400, daily_tokens: 500_000, sec: 'medium',
    models: [
      { id: 'openai/gpt-oss-120b', tags: ['reasoning', 'tool'] },
      { id: 'qwen/qwen3.8-27b', tags: ['fast', 'coding'] },
      { id: 'openai/gpt-oss-20b', tags: ['fast'] },
    ],
    note: 'WORKS. Very fast, generous free RPM. Default for quick classification and payload drafting.',
  },
  openrouter: {
    label: 'OpenRouter', auth: 'bearer', key: 'openrouter',
    base: 'https://openrouter.ai/api/v1', chat: '/chat/completions', list: '/models', keyinfo: '/key',
    rpm: 20, daily_req: 1000, daily_tokens: null, sec: 'low',
    models: [
      { id: 'z-ai/glm-5.3:free', tags: ['reasoning', 'coding', 'long'] },
      { id: 'nvidia/nemotron-3.5-super-vl:free', tags: ['reasoning', 'tool', 'vision'] },
      { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', tags: ['reasoning', 'long'] },
      { id: 'nvidia/nemotron-3.5-lightning:free', tags: ['fast'] },
      { id: 'google/gemma-4-31b-it:free', tags: ['reasoning', 'vision'] },
      { id: '~z-ai/glm-latest:free', tags: ['reasoning', 'coding'] },
      { id: 'recursive/flint-v1.1:free', tags: ['fast'] },
    ],
    note: 'WORKS. One key, many :free models; a 429 on one :free model moves to the next.',
  },
  openrouter_alt: {
    label: 'OpenRouter (2nd key)', auth: 'bearer', key: 'openrouter_alt',
    base: 'https://openrouter.ai/api/v1', chat: '/chat/completions', list: '/models',
    rpm: 20, daily_req: 1000, daily_tokens: null, sec: 'low',
    models: [
      { id: 'z-ai/glm-5.3:free', tags: ['reasoning', 'coding', 'long'] },
      { id: 'nvidia/nemotron-3.5-super-vl:free', tags: ['reasoning', 'tool', 'vision'] },
      { id: 'nvidia/nemotron-3.5-lightning:free', tags: ['fast'] },
    ],
    note: 'WORKS. Second OpenRouter key = a second free daily quota.',
  },
  tokenharbor: {
    label: 'TokenHarbor', auth: 'bearer', key: 'tokenharbor',
    base: 'https://tokenharbor.ai/v1', chat: '/chat/completions', list: '/models',
    rpm: 20, daily_req: null, daily_tokens: null, sec: 'low',
    models: [
      { id: 'deepseek-v4.1-flash:free', tags: ['reasoning', 'coding', 'long'] },
      { id: 'deepseek-v4-flash:free', tags: ['fast', 'coding'] },
    ],
    note: 'WORKS. Only the ":free" ids are free (bare ids bill a $0 wallet → 402). Apex host, not api.',
  },
  apinex: {
    label: 'APInex', auth: 'bearer', key: 'apinex',
    base: 'https://api.apinex.bond/v1', chat: '/chat/completions', list: '/models',
    rpm: 15, daily_req: null, daily_tokens: 25_000_000, sec: 'medium',
    models: [
      { id: 'free/glm-5.3', tags: ['reasoning', 'coding', 'long', 'tool'] },
      { id: 'free/deepseek-v4.1-flash', tags: ['reasoning', 'coding', 'long'] },
      { id: 'free/glm-5.3-flash', tags: ['fast'] },
    ],
    note: 'WORKS on the "free/" ids only (paid ids → 402 at $0 balance).',
  },
  fireworks: {
    label: 'Fireworks', auth: 'bearer', key: 'fireworks',
    base: 'https://api.fireworks.ai/inference/v1', chat: '/chat/completions', list: '/models',
    rpm: 60, daily_req: null, daily_tokens: null, sec: 'low',
    models: [
      { id: 'accounts/fireworks/models/deepseek-v4p1-flash', tags: ['reasoning', 'coding'] },
      { id: 'accounts/fireworks/models/deepseek-v4p1-flash-1017', tags: ['reasoning', 'coding'] },
    ],
    note: 'WORKS. Credit-based trial — watch the balance.',
  },
  zai: {
    label: 'Z.AI / GLM', auth: 'bearer', key: 'zai',
    base: 'https://api.z.ai/api/paas/v4', chat: '/chat/completions', list: '/models',
    rpm: 30, daily_req: null, daily_tokens: null, sec: 'medium',
    models: [
      { id: 'glm-4.5-flash', tags: ['fast', 'coding'] },
      { id: 'glm-4.6', tags: ['reasoning', 'coding', 'long'] },
      { id: 'glm-4.5-air', tags: ['fast'] },
    ],
    note: 'WORKS on glm-4.5-flash (free); glm-4.6 is often 429.',
  },
  cohere: {
    label: 'Cohere', auth: 'bearer', key: 'cohere',
    base: 'https://api.cohere.ai/compatibility/v1', chat: '/chat/completions', list: '/models',
    rpm: 20, daily_req: 1000, daily_tokens: null, sec: 'high',
    models: [
      { id: 'command-a-03-2025', tags: ['reasoning', 'tool', 'long'] },
      { id: 'command-a-reasoning-08-2025', tags: ['reasoning'] },
    ],
    note: 'WORKS via the OpenAI-compatibility endpoint (command-r* were removed 2025-09). Trial key: non-commercial.',
  },
  cloudflare: {
    label: 'Cloudflare Workers AI', auth: 'cloudflare', key: 'cloudflare_worker', acct: 'cloudflare_account_id',
    base: 'https://api.cloudflare.com/client/v4', native: 'cloudflare',
    rpm: 300, daily_req: 10000, daily_tokens: null, sec: 'medium',
    models: [
      { id: '@cf/meta/llama-3.1-8b-instruct', tags: ['fast'] },
      { id: '@hf/thebloke/deepseek-coder-6.7b-instruct-awq', tags: ['coding'] },
    ],
    note: 'WORKS. 10k requests/day — bulk lane (small models: classification, not reasoning).',
  },
  github_models: {
    label: 'GitHub Models', auth: 'bearer', key: 'github_models',
    base: 'https://models.github.ai/inference', chat: '/chat/completions',
    rpm: 15, daily_req: 150, daily_tokens: null, sec: 'high',
    models: [
      { id: 'openai/gpt-4.1-mini', tags: ['fast', 'tool', 'vision'] },
      { id: 'openai/gpt-4.1', tags: ['reasoning', 'tool', 'vision', 'long'] },
    ],
    note: 'WORKS. Low daily cap (~150 req) — quality lane for reports/vision, not bulk.',
  },
  pollinations: {
    label: 'Pollinations', auth: 'bearer', key: 'pollinations',
    base: 'https://text.pollinations.ai/openai', chat: '/chat/completions',
    rpm: 10, daily_req: null, daily_tokens: null, sec: 'low',
    models: [{ id: 'openai-fast', tags: ['fast'] }],
    note: 'Model id is now openai-fast (was openai). Small free lane; extra voter.',
  },
  kilo: {
    label: 'Kilo Gateway', auth: 'none', key: null,
    base: 'https://api.kilo.ai/api/gateway/v1', chat: '/chat/completions', list: '/models',
    rpm: null, daily_req: null, daily_tokens: null, sec: 'low',
    models: [
      { id: 'z-ai/glm-5.3:free', tags: ['reasoning', 'coding'] },
      { id: 'nvidia/nemotron-3.5-lightning:free', tags: ['fast'] },
    ],
    note: 'WORKS. KEYLESS. ~200 req/hr per IP.',
  },
  opencode: {
    label: 'OpenCode Zen', auth: 'bearer', key: 'opencode',
    base: 'https://opencode.ai/zen/v1', chat: '/chat/completions', list: '/models',
    rpm: 20, daily_req: null, daily_tokens: null, sec: 'medium',
    models: [
      { id: 'deepseek-v4.1-flash-free', tags: ['fast', 'reasoning', 'coding', 'long'] },
      { id: 'nemotron-3.5-super-vl-free', tags: ['reasoning', 'tool', 'vision'] },
      { id: 'mimo-v2.6-flash-free', tags: ['fast', 'coding'] },
      { id: 'big-pickle', tags: ['reasoning'] },
    ],
    note: 'Often 429 (free limit shared with the opencode CLI). Only "-free" ids + big-pickle are free. Late fallback.',
  },
  opencode_alt: {
    label: 'OpenCode Zen (2nd key)', auth: 'bearer', key: 'opencode_2',
    base: 'https://opencode.ai/zen/v1', chat: '/chat/completions', list: '/models',
    rpm: 20, daily_req: null, daily_tokens: null, sec: 'medium',
    models: [
      { id: 'deepseek-v4.1-flash-free', tags: ['fast', 'reasoning', 'coding', 'long'] },
      { id: 'big-pickle', tags: ['reasoning'] },
    ],
    note: 'Second OpenCode key. 429 "Free usage limit reached" on 2026-12-29, like the first one.',
  },
  ovhcloud: {
    label: 'OVHcloud AI Endpoints', auth: 'none', key: null,
    base: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1', chat: '/chat/completions', list: '/models',
    rpm: 2, daily_req: null, daily_tokens: null, sec: 'low',
    models: [
      { id: 'gpt-oss-120b', tags: ['reasoning', 'tool'] },
      { id: 'Qwen3.5-397B-A17B', tags: ['reasoning', 'coding'] },
      { id: 'Meta-Llama-3_3-70B-Instruct', tags: ['reasoning', 'tool'] },
    ],
    note: 'KEYLESS but anon ~2 RPM (frequent 429). Last-resort lane.',
  },
  orcarouter: {
    label: 'OrcaRouter', auth: 'bearer', key: 'orcarouter',
    base: 'https://api.orcarouter.ai/v1', chat: '/chat/completions', list: '/models',
    rpm: null, daily_req: null, daily_tokens: null, sec: 'low',
    models: [
      { id: 'deepseek/deepseek-v4.1-flash-1214-free', tags: ['reasoning', 'coding'] },
      { id: 'z-ai/glm-5.3-flash-free', tags: ['fast', 'coding'] },
      { id: 'orcarouter/free', tags: ['fast'] },
    ],
    note: 'Free ids capacity-throttled / free allowance often exhausted (402). Last-resort lane.',
  },
  sandbase: {
    label: 'SandBase', auth: 'bearer', key: 'sandbase',
    base: 'https://api.sandbase.ai/v1', chat: '/chat/completions', list: '/models',
    rpm: null, daily_req: null, daily_tokens: null, sec: 'medium', paid: true,   // billed from the wallet: never without paid:true
    models: [
      { id: 'deepseek/deepseek-v4.1-flash', tags: ['reasoning', 'coding', 'long'] },
      { id: 'moonshotai/kimi-k3.1-pro', tags: ['reasoning', 'long', 'tool'] },
      { id: 'z-ai/glm-5.3-flash', tags: ['fast'] },
    ],
    note: 'WORKS, but SandBase bills models from your wallet balance — strong lane, keep it behind the free ones.',
  },
  anthropic_claude: {
    label: 'Anthropic Claude', auth: 'xapikey', key: 'anthropic_claude',
    base: 'https://api.anthropic.com/v1', native: 'anthropic', list: '/models',
    rpm: 50, daily_req: 20, daily_tokens: null, sec: 'high', paid: true,   // daily_req = spending cap: at most 20 calls a day
    models: [
      { id: 'claude-haiku-5-5', tags: ['fast', 'tool', 'vision'] },
      { id: 'claude-sonnet-5-5', tags: ['reasoning', 'coding', 'tool', 'vision', 'long'] },
    ],
    note: 'PAID per token, capped at 20 calls/day. Used only as the hard-case judge. No credit today (2026-12-21): self-disables on "credit balance" and works again once credits are added.',
  },
  // ---- known broken: kept so they come back with one edit once the account is fixed ----
  mistral: {
    label: 'Mistral', auth: 'bearer', key: 'mistral',
    base: 'https://api.mistral.ai/v1', chat: '/chat/completions', list: '/models',
    rpm: 60, daily_req: null, daily_tokens: null, sec: 'low',
    models: [{ id: 'mistral-small-latest', tags: ['fast'] }, { id: 'mistral-large-latest', tags: ['reasoning', 'tool'] }, { id: 'codestral-latest', tags: ['coding'] }],
    off: '402 "You need a subscription" — activate the free Experiment plan at console.mistral.ai',
  },
  nvidia: {
    label: 'NVIDIA NIM', auth: 'bearer', key: 'nvidia',
    base: 'https://integrate.api.nvidia.com/v1', chat: '/chat/completions', list: '/models',
    rpm: 40, daily_req: null, daily_tokens: null, sec: 'medium',
    models: [{ id: 'qwen/qwen4-35b-a3b', tags: ['fast', 'coding', 'reasoning'] }, { id: 'nvidia/nemotron-3.5-lightning-30b-a3b', tags: ['fast'] }, { id: 'z-ai/glm-5.3-flash', tags: ['coding'] }, { id: 'moonshotai/kimi-k3.1-pro', tags: ['reasoning', 'long'] }],
    note: 'New key 2026-12-21: qwen4 + nemotron-lightning answer in <1s; glm/kimi often time out, nemotron-ultra DEGRADED.',
  },
  sambanova: {
    label: 'SambaNova', auth: 'bearer', key: 'sambanova',
    base: 'https://api.sambanova.ai/v1', chat: '/chat/completions', list: '/models',
    rpm: 30, daily_req: null, daily_tokens: null, sec: 'medium',
    models: [{ id: 'gpt-oss-120b', tags: ['fast', 'reasoning'] }, { id: 'GLM-5.3', tags: ['reasoning', 'coding'] }],
    off: '402 PAYMENT_REQUIRED (balance 0)',
  },
  ollama: {
    label: 'Ollama Cloud', auth: 'bearer', key: 'ollama',
    base: 'https://ollama.com/v1', chat: '/chat/completions', list: '/models',
    rpm: 20, daily_req: null, daily_tokens: null, sec: 'low',
    models: [{ id: 'gpt-oss:120b', tags: ['reasoning', 'tool'] }, { id: 'qwen3-coder:480b', tags: ['coding', 'long'] }],
    off: '"Add usage credits or subscribe" — free tier exhausted/removed',
  },
  huggingface: {
    label: 'Hugging Face Router', auth: 'bearer', key: 'huggingface',
    base: 'https://router.huggingface.co/v1', chat: '/chat/completions', list: '/models',
    rpm: 10, daily_req: null, daily_tokens: null, sec: 'low',
    models: [{ id: 'openai/gpt-oss-120b', tags: ['reasoning'] }, { id: 'Qwen/Qwen2.5-Coder-32B-Instruct', tags: ['coding'] }],
    off: '402 "Purchase pre-paid credits" — monthly free credits used up',
  },
  deepseek: {
    label: 'DeepSeek', auth: 'bearer', key: 'deepseek',
    base: 'https://api.deepseek.com/v1', chat: '/chat/completions', list: '/models',
    rpm: null, daily_req: null, daily_tokens: null, sec: 'medium',
    models: [{ id: 'deepseek-chat', tags: ['reasoning', 'coding'] }],
    off: '402 Insufficient Balance (pay-as-you-go)',
  },
  moonshot: {
    label: 'Moonshot / Kimi', auth: 'bearer', key: 'moonshot',
    base: 'https://api.moonshot.ai/v1', chat: '/chat/completions', list: '/models',
    rpm: null, daily_req: null, daily_tokens: null, sec: 'medium',
    models: [{ id: 'kimi-k2-turbo-preview', tags: ['reasoning', 'long'] }],
    off: '401 Invalid Authentication on BOTH api.moonshot.ai and api.moonshot.cn (checked 2026-12-21) — key revoked/expired: make a new one at platform.moonshot.ai',
  },
  minimax: {
    label: 'MiniMax', auth: 'bearer', key: 'minimax',
    base: 'https://api.minimax.io/v1', chat: '/chat/completions',
    rpm: null, daily_req: null, daily_tokens: null, sec: 'medium',
    models: [{ id: 'MiniMax-M4', tags: ['reasoning'] }, { id: 'MiniMax-M4-Highspeed', tags: ['fast'] }],
    off: '402 insufficient balance on MiniMax-M4 (checked 2026-12-21) — top up at platform.minimax.io, then remove `off`',
  },
  llm7: {
    label: 'LLM7.io', auth: 'bearer', key: 'llm7',
    base: 'https://api.llm7.io/v1', chat: '/chat/completions', list: '/models',
    rpm: 60, daily_req: null, daily_tokens: null, sec: 'low',
    models: [{ id: 'deepseek-v4.1-flash-1017', tags: ['fast', 'reasoning', 'coding'] }, { id: 'gemini-3.8-flash', tags: ['fast', 'long'] }],
    note: 'No longer keyless (401 "Missing API key"). Get a free token at llm7.io and add llm7=... to ~/tools/api.',
  },
  agnes: {
    label: 'Agnes AI', auth: 'bearer', key: 'agnes',
    base: 'https://apihub.agnes-ai.com/v1', chat: '/chat/completions', list: '/models',
    rpm: 30, daily_req: null, daily_tokens: null, sec: 'low',
    models: [{ id: 'agnes-3.0-flash', tags: ['fast'] }],
    note: 'Key in ~/tools/api (works 2026-12-21, ~0.6s). Fast lane.',
  },
};
// Disabled by the user (2026-12-21): dead key or needs paid credit. Kept above for reference; not routed, not health-checked.
// Re-enable by deleting the name here (and the `off` line) once the account is fixed.
export const DISABLED = ['github_models', 'llm7', 'moonshot', 'minimax', 'mistral', 'deepseek', 'ollama', 'huggingface', 'sambanova'];
// A parked lane comes back by itself: `llm_health provider:"mistral"` tests it, and once it really answers it is remembered
// in revived.json and routed again. Pay-as-you-go accounts come back as paid lanes (only used with paid:true).
const REVIVED = path.join(STATE, 'revived.json');
const PAYG = ['deepseek', 'moonshot', 'minimax', 'sambanova', 'huggingface', 'ollama'];
export const PARKED = {};
for (const n of DISABLED) { if (PAYG.includes(n)) PROVIDERS[n].paid = true;
  if (readJson(REVIVED, {})[n]) delete PROVIDERS[n].off; else { PARKED[n] = PROVIDERS[n]; delete PROVIDERS[n]; } }
async function testParked(n) {
  PROVIDERS[n] = PARKED[n]; const off = PROVIDERS[n].off; delete PROVIDERS[n].off;
  const res = await health(n, { explicit: true });
  if (res.ok) { delete PARKED[n]; writeJson(REVIVED, { ...readJson(REVIVED, {}), [n]: new Date().toISOString() }); return { ...res, status: `${res.status}. Switched back on${PROVIDERS[n].paid ? ' as a paid lane (used only with paid:true)' : ''}` }; }
  if (off) PROVIDERS[n].off = off; delete PROVIDERS[n]; return { ...res, parked: true };
}
// Names used elsewhere (old notes, providers.json) → registry id.
export const ALIASES = { 'opencode-zen': 'opencode', 'kilo-gateway': 'kilo', anthropic: 'anthropic_claude', claude: 'anthropic_claude', hf: 'huggingface', github: 'github_models', 'cloudflare-ai': 'cloudflare' };
export const resolveProvider = (n) => (n && (PROVIDERS[n] ? n : ALIASES[n])) || null;

// Recon / OSINT APIs (not LLMs) — exposed to the hunting workflow.
export const RECON = {
  shodan: { key: 'shodan', note: 'host/port/service/CVE intel by IP; search by facet.' },
  virustotal: { key: 'virustotal', note: 'domain/IP/file/URL reputation; passive DNS; 4 req/min, 500/day free.' },
  censys: { key: 'censys', note: 'internet-wide host + cert search (attack-surface mapping).' },
};

// ---------- task routing ----------
// Task type -> ordered provider preference (working free lanes first; paid / throttled last). First healthy +
// under-cap wins; the rest are fallback. Providers marked `off` are skipped automatically.
export const ROUTES = {
  recon_triage:   ['cerebras', 'groq', 'cloudflare', 'kilo', 'tokenharbor', 'openrouter', 'openrouter_alt', 'pollinations', 'zai', 'ovhcloud', 'agnes'],
  code_analysis:  ['apinex', 'tokenharbor', 'fireworks', 'cerebras', 'openrouter', 'groq', 'kilo', 'openrouter_alt', 'zai', 'cohere', 'opencode', 'sandbase', 'ollama', 'nvidia'],
  exploit_dev:    ['openrouter', 'kilo', 'tokenharbor', 'apinex', 'fireworks', 'openrouter_alt', 'pollinations', 'ovhcloud', 'orcarouter', 'sandbase', 'ollama', 'huggingface'],
  deep_reasoning: ['apinex', 'tokenharbor', 'openrouter', 'cerebras', 'groq', 'openrouter_alt', 'fireworks', 'kilo', 'zai', 'opencode', 'sandbase', 'orcarouter', 'nvidia'],
  long_context:   ['apinex', 'tokenharbor', 'openrouter', 'openrouter_alt', 'cohere', 'opencode', 'sandbase'],
  vision:         ['openrouter', 'openrouter_alt', 'github_models', 'opencode', 'anthropic_claude'],
  report_writing: ['cohere', 'apinex', 'github_models', 'openrouter', 'tokenharbor', 'zai', 'sandbase', 'anthropic_claude', 'agnes'],
  default:        ['groq', 'cerebras', 'openrouter', 'kilo', 'tokenharbor', 'apinex', 'openrouter_alt', 'cloudflare', 'zai', 'github_models', 'opencode', 'agnes'],
};

// ---------- usage ledger (per day, per provider) ----------
function today() { return new Date().toISOString().slice(0, 10); }
// Read from disk every time: other agents' processes write it too, and a copy kept in memory overwrote their counts and
// kept yesterday's caps and "dead" marks alive in long sessions.
function ledger() {
  const j = readJson(LEDGER);
  return j && j.date === today() ? { req: {}, tokens: {}, cooldown: {}, dead: {}, ...j } : { date: today(), req: {}, tokens: {}, cooldown: {}, dead: {} };
}
const saveLedger = (l) => writeJson(LEDGER, l);
// ---------- lane scoring: success rate + speed per provider, smoothed (EWMA), kept across days ----------
const STATS = path.join(path.dirname(LEDGER), 'lane-stats.json');
function loadStats() { try { return JSON.parse(fs.readFileSync(STATS, 'utf8')); } catch { return {}; } }
function laneStat(name, ok, secs) {
  try { const s = loadStats(); const x = s[name] || { ok: 0.7, secs: 5, n: 0 };
    x.ok = x.ok * 0.8 + (ok ? 1 : 0) * 0.2; if (ok && secs) x.secs = x.secs * 0.8 + secs * 0.2; x.n++; x.at = Date.now(); s[name] = x;
    writeJson(STATS, s); } catch {}
}
// higher is better: reliability dominates, speed breaks ties
export function laneScore(name, st = loadStats()) { const x = st[name]; const low = PROVIDERS[name] && pressure(name) > 0.8 ? 0.5 : 0; if (!x) return 0.7 - low;
  const w = 0.5 ** ((Date.now() - (x.at || 0)) / (6 * 3600e3)); return 0.7 * (1 - w) + (x.ok - Math.min(x.secs, 60) / 200) * w - low; }   // old results fade (half in 6 h), so a lane that had a bad day is tried again   // almost used up: keep the rest in reserve
export function laneStats() { const st = loadStats(); return Object.fromEntries(Object.entries(st).map(([k, v]) => [k, { ok: +v.ok.toFixed(2), secs: +v.secs.toFixed(1), calls: v.n, score: +laneScore(k, st).toFixed(2) }])); }
const byScore = (list) => { const st = loadStats(); return list.map((n, i) => ({ n, i, s: laneScore(n, st) })).sort((a, b) => (b.s < 0.35) - (a.s < 0.35) || (a.s < 0.35 && b.s < 0.35 ? b.s - a.s : 0) || a.i - b.i).map(x => x.n); };
function record(name, tokens = 0) {
  const l = ledger(); l.req[name] = (l.req[name] || 0) + 1; l.tokens[name] = (l.tokens[name] || 0) + tokens; saveLedger(l);
}
function overCap(name) {
  const l = ledger(), p = PROVIDERS[name];
  if (p.daily_req && (l.req[name] || 0) >= p.daily_req) return 'daily request cap';
  if (p.daily_tokens && (l.tokens[name] || 0) >= p.daily_tokens) return 'daily token cap';
  const b = blocked(name, { fp: fpOf(name) }); if (b) return b.due ? `waiting for a recovery test (was: ${b.kind})` : `${{ rate: 'rate limited', quota: 'quota used up', credit: 'no credit', auth: 'key rejected', down: 'not answering' }[b.kind]}, ${b.stated ? 'back' : 'next try'} in ${human(b.until - Date.now())}`;
  return null;
}
const fpOf = (n) => fingerprint(keys()[PROVIDERS[n]?.key]);
const out = (name, info) => block(name, info, { fp: fpOf(name), used: ledger().req[name] || 0 });
const cool = (name, why = '') => out(name, { kind: 'down', why });
const kill = (name, info) => out(name, info);
// how much of today's allowance is gone (0..1), from the published cap or the one learned the hard way
export function pressure(name) { const l = ledger(), p = PROVIDERS[name], c = learnedCap(name); return Math.max(p.daily_req ? (l.req[name] || 0) / p.daily_req : 0, p.daily_tokens ? (l.tokens[name] || 0) / p.daily_tokens : 0, c ? (l.req[name] || 0) / c : 0); }

// ---------- request builders (per auth/native style) ----------
function buildChat(name, model, messages, max_tokens) {
  const p = PROVIDERS[name], k = keys();
  const sys = messages.find(m => m.role === 'system')?.content;
  const user = messages.filter(m => m.role !== 'system');
  if (p.native === 'gemini') {
    return { url: `${p.base}/models/${model}:generateContent?key=${k[p.key]}`, headers: { 'Content-Type': 'application/json' },
      body: { contents: user.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })), ...(sys ? { systemInstruction: { parts: [{ text: sys }] } } : {}), generationConfig: { maxOutputTokens: max_tokens } } };
  }
  if (p.native === 'anthropic') {
    return { url: `${p.base}/messages`, headers: { 'x-api-key': k[p.key], 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
      body: { model, max_tokens: max_tokens || 1024, ...(sys ? { system: sys } : {}), messages: user } };
  }
  if (p.native === 'cloudflare') {
    return { url: `${p.base}/accounts/${k[p.acct]}/ai/run/${model}`, headers: { Authorization: `Bearer ${k[p.key]}`, 'Content-Type': 'application/json' },
      body: { messages, max_tokens } };
  }
  // OpenAI-compatible default
  return { url: `${p.base}${p.chat || '/chat/completions'}`, headers: { ...(p.auth === 'none' || !k[p.key] ? {} : { Authorization: `Bearer ${k[p.key]}` }), 'Content-Type': 'application/json' },
    body: { model, messages, ...(max_tokens ? { max_tokens } : {}) } };
}
function extractText(name, j) {
  const p = PROVIDERS[name];
  try {
    if (p.native === 'gemini') return j.candidates?.[0]?.content?.parts?.map(x => x.text).join('') || '';
    if (p.native === 'anthropic') return j.content?.map(x => x.text || '').join('') || '';
    if (p.native === 'cloudflare') { const r = j.result?.response; return typeof r === 'string' ? r : r == null ? '' : JSON.stringify(r); }
    const c = j.choices?.[0]?.message?.content;
    return typeof c === 'string' ? c : Array.isArray(c) ? c.map(x => x.text || '').join('') : '';
  } catch { return ''; }
}
function usageTokens(name, j) {
  const u = j.usage || j.usageMetadata || {};
  return u.total_tokens || u.totalTokenCount || ((u.prompt_tokens || u.input_tokens || 0) + (u.completion_tokens || u.output_tokens || 0)) || 0;
}
const usable = (n) => { const p = PROVIDERS[n]; return !!p && (p.auth === 'none' || haveKey(p.key)); };

// candidate list for a task, honoring an optional pin. Known-broken (`off`) and keyless-but-needs-key providers are skipped.
export function candidates(taskType, pin, { includePaid = false } = {}) {
  if (pin) { const r = resolveProvider(pin); if (!r) throw new Error(`unknown provider "${pin}". Known: ${Object.keys(PROVIDERS).join(', ')}`); return [r]; }
  return byScore((ROUTES[taskType] || ROUTES.default).filter(n => PROVIDERS[n] && usable(n) && !PROVIDERS[n].off && (includePaid || !PROVIDERS[n].paid)));
}
// every provider that is currently worth calling (key present, not `off`, not capped/cooling/dead)
export function liveProviders({ includePaid = false } = {}) {
  const st = loadStats();
  return Object.keys(PROVIDERS).filter(n => usable(n) && !PROVIDERS[n].off && !overCap(n) && (includePaid || !PROVIDERS[n].paid)).sort((a, b) => laneScore(b, st) - laneScore(a, st));
}

// A response that says "this MODEL is gone / not served / not free" → try the provider's next model, not the next provider.
const MODEL_GONE_RE = /model[^"]{0,40}(not (found|available|exist|supported|deployed)|does not exist|no longer|removed|retired|end of life|deprecated|no (available )?(serving )?capacity)|model_not_found|NOT_FOUND|unknown model|invalid model|end of its life|"status":410/i;

// ---------- the router ----------
// One call to one provider, walking its models in order. Returns {ok, text, model, usage} or {ok:false, why, scope}
// where scope 'provider' = give up on this provider, 'cool'/'dead' already recorded.
async function tryProvider(name, msgs, opts) {
  const r = await tryModels(name, msgs, opts); if (r.ok) { unblock(name); unblock(`${name}|${r.model}`); return r; }
  if (r.gone && await discover(name)) return tryModels(name, msgs, { ...opts, model: undefined });
  return r;
}
async function tryModels(name, msgs, { model, max_tokens, timeoutMs, force = false }) {
  const p = PROVIDERS[name];
  const ids = [...new Set([...p.models.map(m => m.id), ...foundModels(name)])]; const all = model ? [model, ...ids.filter(id => id !== model)] : ids;
  const open = force ? all : all.filter(m => !blocked(`${name}|${m}`)); const order = open.length ? open : all;   // skip models known to be used up
  const notes = []; let paywalled = 0, limited = 0, gone = 0; const lims = [];
  for (const m of order) {
    const r = buildChat(name, m, msgs, max_tokens);
    let resp, body = '';
    try {
      resp = await fetch(r.url, { method: 'POST', headers: r.headers, body: JSON.stringify(r.body), signal: AbortSignal.timeout(timeoutMs) });
      body = await resp.text();
    } catch (e) { cool(name, String(e.message || e).slice(0, 80)); return { ok: false, why: `${String(e.message || e).slice(0, 80)}` }; }
    const snip = body.replace(/\s+/g, ' ').slice(0, 120);
    if (resp.status === 429) { limited++; notes.push(`${m}: 429`); const i = classifyLimit(429, resp.headers, body); lims.push(i); block(`${name}|${m}`, i);
      if (limited >= 3 || limited === order.length) { const e = soonest(lims); out(name, e); return { ok: false, limited: true, why: `429 ${e.kind === 'quota' ? 'quota used up' : 'rate-limited'} (${notes.join('; ')})` }; } continue; }
    if (resp.status === 401 || resp.status === 403) {
      if (MODEL_GONE_RE.test(body)) { notes.push(`${m}: ${resp.status}`); continue; }
      kill(name, { kind: 'auth', why: `auth rejected (${resp.status})` }); return { ok: false, limited: true, why: `auth rejected (${resp.status}): ${snip}` };
    }
    if (/credit balance|insufficient (funds|balance|credit)/i.test(body)) { kill(name, { kind: 'credit', why: 'no credit' }); return { ok: false, limited: true, why: 'no credit on this account' }; }
    if (resp.status === 402) { paywalled++; notes.push(`${m}: 402 needs balance`); continue; }
    if (resp.status === 404 || resp.status === 410 || (resp.status === 400 && MODEL_GONE_RE.test(body)) || (resp.status === 503 && MODEL_GONE_RE.test(body))) { gone++; notes.push(`${m}: ${resp.status} model unavailable`); continue; }
    if (resp.status >= 500) { cool(name, `HTTP ${resp.status}`); return { ok: false, why: `HTTP ${resp.status}` }; }
    let j; try { j = JSON.parse(body); } catch {
      // some gateways (GitHub Models, Pollinations) answer 200 text/plain with just the reply
      if (resp.ok && /text\/plain/i.test(resp.headers.get('content-type') || '') && body.trim()) { record(name, 0); return { ok: true, text: body.trim(), model: m, usage: 0, notes }; }
      notes.push(`${m}: non-JSON reply`); continue;
    }
    if (!resp.ok) { notes.push(`${m}: ${resp.status} ${snip}`); continue; }
    const text = extractText(name, j);
    const usage = usageTokens(name, j);
    record(name, usage);
    if (!text.trim()) {
      // reasoning models spend the budget thinking: retry this model once with a bigger budget before moving on
      if (max_tokens < 4096 && !r.body.__retried) {
        try { const r2 = buildChat(name, m, msgs, Math.min(max_tokens * 4, 8192));
          const resp2 = await fetch(r2.url, { method: 'POST', headers: r2.headers, body: JSON.stringify(r2.body), signal: AbortSignal.timeout(timeoutMs) });
          if (resp2.ok) { const j2 = JSON.parse(await resp2.text()); const t2 = extractText(name, j2); if (t2.trim()) { const u2 = usageTokens(name, j2); record(name, u2); return { ok: true, text: t2, model: m, usage: u2, notes: notes.concat(`${m}: retried with a bigger token budget`) }; } }
        } catch {}
      }
      notes.push(`${m}: empty reply (reasoning model ran out of max_tokens?)`); continue;
    }
    const cut = j.choices?.[0]?.finish_reason === 'length' || j.stop_reason === 'max_tokens';
    return { ok: true, text, model: m, usage, notes, cut };
  }
  if (paywalled && paywalled === order.length) kill(name, { kind: 'credit', why: 'every model needs balance (402)' });
  else if (lims.length) out(name, soonest(lims));
  else cool(name, notes.join('; ').slice(0, 120));
  return { ok: false, limited: !!(paywalled || lims.length), gone: gone > 0 && gone === order.length, why: notes.join('; ') || 'no model answered' };
}
const soonest = (l) => l.slice().sort((a, b) => (a.kind === 'quota') - (b.kind === 'quota') || (a.until || Infinity) - (b.until || Infinity))[0];

// Free models are retired all the time. When every model of a lane is gone, look up what it serves now. Only on accounts
// that cannot be billed, or ids that are marked free.
const MARKED = /(:free|-free)$|^free\//, FREE_ONLY = ['openrouter', 'openrouter_alt', 'tokenharbor', 'orcarouter', 'apinex', 'opencode', 'opencode_alt', 'kilo'], ANY = ['groq', 'cerebras', 'nvidia'];
async function discover(name) {
  if (!FREE_ONLY.includes(name) && !ANY.includes(name)) return false; const p = PROVIDERS[name], k = keys()[p.key];
  try { const j = await (await fetch(`${p.base}${p.list || '/models'}`, { headers: k ? { Authorization: `Bearer ${k}` } : {}, signal: AbortSignal.timeout(15000) })).json(); const known = new Set(p.models.map(m => m.id));
    const ids = (j.data || j.models || []).map(m => m.id || m.name).filter(id => typeof id === 'string' && !known.has(id) && (ANY.includes(name) || MARKED.test(id)) && !/whisper|tts|speech|embed|guard|image|vision|-vl|audio|rerank|moderat|ocr|video|safety|reward|parse/i.test(id));
    const rank = (id) => (/gpt-oss|deepseek|glm|qwen|kimi|nemotron|llama|mistral/i.test(id) ? 0 : 1); const best = ids.sort((a, b) => rank(a) - rank(b)).slice(0, 4); if (!best.length) return false; saveModels(name, best); return true; } catch { return false; }
}
// Recovery tests: lanes whose long pause is over get one tiny real call; so do parked lanes when their key was changed
// (or once a week). Started in the background by every delegated task, so lanes return without anyone thinking of it.
export async function recover() {
  const jobs = [];
  for (const n of Object.keys(PROVIDERS)) { if (PROVIDERS[n].paid || !usable(n)) continue; const b = blocked(n, { fp: fpOf(n) }); if (b?.due && lease(n)) jobs.push(health(n)); }
  for (const n of Object.keys(PARKED)) { const key = keys()[PARKED[n].key]; if (PAYG.includes(n) || n === 'github_models' || !key) continue; const id = `parked:${n}`, fp = fingerprint(key), b = blocked(id, { fp }); if (b && !b.due) continue; if (!lease(id)) continue;
    jobs.push(testParked(n).then(r => { if (r.ok) unblock(id); else block(id, { kind: 'credit', why: r.status, until: Date.now() + 7 * 864e5, stated: false }, { fp }); unblock(n); return r; })); }
  return (await Promise.allSettled(jobs)).map(r => r.value).filter(Boolean);
}
// what is usable now, and when the next lane comes back
export function capacity() {
  const names = Object.keys(PROVIDERS).filter(n => usable(n) && !PROVIDERS[n].off && !PROVIDERS[n].paid), ready = names.filter(n => !overCap(n)); const midnight = Date.parse(today()) + 864e5;
  const next = names.filter(n => overCap(n)).map(n => { const b = blocked(n, { fp: fpOf(n) }); return b ? (b.due ? Date.now() : b.until) : midnight; }).sort((a, b) => a - b)[0] || null;
  return { ready, next, of: names.length };
}
export function limitsStatus() {
  const c = capacity(), now = Date.now(); const row = (id, e) => `${id}: ${e.kind}, ${now >= e.until ? 'to be tried again now' : `${e.stated ? 'back' : 'next try'} in ${human(e.until - now)}`}, out for ${human(now - e.since)}${e.strikes > 1 ? `, failed ${e.strikes}x` : ''}${{ credit: ' -> needs credit', auth: ' -> needs a new key or login' }[e.kind] || ''}`;
  const L = Object.entries(allLimits()); return { ready: c.ready.length, of: c.of, ready_lanes: c.ready.map(n => { const x = pressure(n); return x > 0.05 ? `${n} (${Math.min(100, Math.round(x * 100))}% of today used)` : n; }), out: L.filter(([k, e]) => !k.includes('|') && (now < e.until || ['quota', 'credit', 'auth'].includes(e.kind))).map(([k, e]) => row(k, e)), models_out: L.filter(([k, e]) => k.includes('|') && now < e.until).length,
    ...(c.ready.length < 4 ? { warning: `only ${c.ready.length} lane(s) left${c.next ? `; the next one returns in ${human(c.next - now)}` : ''}` } : {}) };
}

export async function complete({ task = 'default', provider, model, prompt, messages, system, max_tokens = 1024, timeoutMs = 60000, tier, includePaid = false, scrubbed = false }) {
  const msgs = (scrubbed ? (x) => x : scrubMsgs)(messages || [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: prompt }]);
  const cands = candidates(task, provider, { includePaid });
  if (!provider && cands.every(n => overCap(n))) cands.push(...liveProviders({ includePaid }).filter(n => !cands.includes(n)));   // the task's own lanes are all out: take any that works
  if (!cands.length) throw new Error(`no working provider for task "${task}" (all off, keyless or capped). See llm_providers.`);
  const tried = [];
  for (const name of cands) {
    if (!usable(name)) { tried.push(`${name}: no key (add ${PROVIDERS[name].key}=… to ${KEYFILE})`); continue; }
    const cap = overCap(name);
    if (cap && !provider) { tried.push(`${name}: ${cap}`); continue; }
    const t0 = Date.now(); const r = await tryProvider(name, msgs, { model: provider ? model : (tier === 'strong' ? STRONG[name] || undefined : undefined), max_tokens, timeoutMs: tier === 'strong' ? Math.max(timeoutMs, 75000) : timeoutMs, force: !!provider }); if (!r.limited) laneStat(name, r.ok, (Date.now() - t0) / 1000);
    if (r.ok) return { provider: name, model: r.model, text: r.text, tried: tried.concat(r.notes.map(n => `${name} ${n}`)), usage: r.usage, cut: !!r.cut };
    tried.push(`${name}: ${r.why}`);
  }
  throw new Error(`all providers failed for task "${task}":\n  ` + tried.join('\n  '));
}

// Same prompt to several providers at once (different models = independent votes). Used for cross-checking and
// for spreading bulk work across every free quota instead of burning one.
// ---------- quality tiers ----------
// Fanout/complete used each provider's FIRST model (often a small fast one) and gave every lane an equal vote, so
// the strongest models (kimi-k3.1-pro, gpt-4.1, Qwen3.5-397B, command-a-reasoning, ...) were almost never asked.
// STRONG = the best free/cheap model per provider; tier:'strong' asks only those lanes, each on its best model.
// Lanes absent here (cloudflare llama-8b, agnes flash, pollinations, kilo/opencode free minis) are tier 'fast' only.
// sandbase is wallet-billed, so it is only used in the strong tier when includePaid is set.
export const STRONG = {
ovhcloud: 'Qwen3.5-397B-A17B', cohere: 'command-a-reasoning-08-2025', nvidia: 'qwen/qwen4-35b-a3b',
  apinex: 'free/glm-5.3', cerebras: 'gpt-oss-120b', groq: 'openai/gpt-oss-120b', fireworks: 'accounts/fireworks/models/deepseek-v4p1-flash',
  tokenharbor: 'deepseek-v4.1-flash:free', openrouter: 'z-ai/glm-5.3:free', openrouter_alt: 'z-ai/glm-5.3:free', orcarouter: 'deepseek/deepseek-v4.1-flash-1214-free',
  sandbase: 'moonshotai/kimi-k3.1-pro', anthropic_claude: null,
};
// strongest first: the judge and tie-breakers walk this list
export const laneReady = (n) => !!PROVIDERS[n] && usable(n) && !overCap(n);
export const JUDGES = ['nvidia', 'cohere', 'ovhcloud', 'apinex', 'fireworks', 'cerebras'];
export function strongLanes({ includePaid = false } = {}) {
  const live = new Set(liveProviders({ includePaid }));
  const st = loadStats();   // best lanes first: a fixed order kept picking dead lanes ahead of working ones
  return Object.keys(STRONG).filter(n => live.has(n)).sort((a, b) => laneScore(b, st) - laneScore(a, st));
}
// Wait for every lane, or stop once enough(answers so far, lanes in total) is true (plus graceMs for stragglers). One slow
// lane used to hold up an answer the others had already agreed on.
export async function settle(lanes, enough, graceMs = 0) {
  const out = new Array(lanes.length).fill(null);
  await new Promise(resolve => {
    let left = lanes.length, grace = null; if (!left) return resolve();
    const finish = () => { clearTimeout(grace); resolve(); };
    lanes.forEach(({ name, promise }, i) => Promise.resolve(promise).catch(e => ({ provider: name, ok: false, error: String(e?.message || e).slice(0, 120) })).then(r => {
      out[i] = r; left--;
      if (!left) return finish();
      if (enough && !grace && enough(out.filter(x => x?.ok), lanes.length)) grace = setTimeout(finish, graceMs);
    }));
  });
  return out.map((r, i) => r || { provider: lanes[i].name, ok: false, skipped: true, error: 'not needed: the other lanes had already answered' });
}
export async function fanout({ prompt, messages, system, providers, n = 6, max_tokens = 1024, timeoutMs = 60000, includePaid = false, tier, extra = [], enough, graceMs = 0 }) {
  const msgs = scrubMsgs(messages || [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: prompt }]);
  const strong = tier === 'strong' && !(providers && providers.length);
  const list = (strong ? strongLanes({ includePaid }) : providers && providers.length ? providers.map(x => { const r = resolveProvider(x); if (!r) throw new Error(`unknown provider "${x}"`); return r; }) : liveProviders({ includePaid })).slice(0, Math.max(1, Math.min(n, 30)));
  const calls = list.map(async name => {
    const t = Date.now();
    if (!usable(name)) return { provider: name, ok: false, error: 'no key' };
    const r = await tryProvider(name, msgs, { model: strong ? STRONG[name] || undefined : undefined, max_tokens, timeoutMs: strong ? Math.max(timeoutMs, 75000) : timeoutMs }); if (!r.limited) laneStat(name, r.ok, (Date.now() - t) / 1000);
    return r.ok ? { provider: name, model: r.model, ok: true, secs: +((Date.now() - t) / 1000).toFixed(1), text: r.text } : { provider: name, ok: false, error: r.why };
  });
  const res = await settle([...list.map((name, i) => ({ name, promise: calls[i] })), ...extra], enough, graceMs);
  return { asked: res.length, answered: res.filter(r => r.ok).length, results: res };
}

// ---------- health check (used by llm_health) ----------
// Default = a REAL one-line chat call through the same code path as llm_complete (listing /models says nothing about
// whether chat works: on 2026-12-18 every provider listed fine but 14 of 19 could not chat). mode:'list' = old cheap check.
export async function health(name, { mode = 'chat', explicit = false } = {}) {
  const p = PROVIDERS[name], k = keys();
  if (p.auth !== 'none' && !k[p.key]) return { provider: name, ok: false, status: `no key (add ${p.key}=… to ${KEYFILE})` };
  if (mode === 'chat') {
    if (p.paid && !explicit) return { provider: name, ok: null, status: 'skipped: paid per token (pass provider to test it)' };
    const t = Date.now();
    // canary: a real model computes 391; a stub/echo endpoint (github_models answered "OK" to everything) cannot
    const r = await tryProvider(name, [{ role: 'user', content: 'What is 17*23? Reply with only the number.' }], { max_tokens: 300, timeoutMs: 45000, force: true });
    if (r.ok && !/391/.test(r.text)) { r.ok = false; r.why = `FAKE/BROKEN: answered ${JSON.stringify(String(r.text).slice(0, 40))} instead of 391`; }
    return { provider: name, ok: r.ok, status: r.ok ? `chat OK via ${r.model} in ${((Date.now() - t) / 1000).toFixed(1)}s` : r.why, ...(p.off ? { marked_off: p.off } : {}) };
  }
  let url, headers = {};
  if (p.native === 'gemini') url = `${p.base}/models?key=${k[p.key]}`;
  else if (p.native === 'anthropic') { url = `${p.base}/models`; headers = { 'x-api-key': k[p.key], 'anthropic-version': '2023-06-01' }; }
  else if (p.native === 'cloudflare') { url = `${p.base}/user/tokens/verify`; headers = { Authorization: `Bearer ${k[p.key]}` }; }
  else if (p.list) { url = `${p.base}${p.list}`; headers = p.key && k[p.key] ? { Authorization: `Bearer ${k[p.key]}` } : {}; }
  else return { provider: name, ok: null, status: 'no list endpoint' };
  try {
    const resp = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
    return { provider: name, ok: resp.ok, status: `${resp.status} (listing only — not proof chat works)` };
  } catch (e) { return { provider: name, ok: false, status: String(e.message || e).slice(0, 60) }; }
}

export function summary() {
  const l = ledger();
  return Object.entries(PROVIDERS).map(([n, p]) => ({
    provider: n, label: p.label, hasKey: p.auth === 'none' || haveKey(p.key),
    state: p.off ? `OFF: ${p.off}` : !usable(n) ? `no key (${p.key})` : overCap(n) || 'ready',
    models: p.models.map(m => `${m.id} [${m.tags.join(',')}]`), rpm: p.rpm,
    daily_req: p.daily_req, daily_tokens: p.daily_tokens, refusal_level: p.sec, paid: !!p.paid,
    today: { req: l.req[n] || 0, tokens: l.tokens[n] || 0 }, note: p.note,
  }));
}

// ---------- recon / OSINT lookups ----------
async function getJson(url, headers = {}) {
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
  const t = await r.text();
  try { return { status: r.status, json: JSON.parse(t) }; } catch { return { status: r.status, text: t.slice(0, 500) }; }
}
async function intelLookup({ source, target, type }) {
  const k = keys();
  if (source === 'shodan') {
    if (!k.shodan) throw new Error('no shodan key');
    const url = type === 'search'
      ? `https://api.shodan.io/shodan/host/search?query=${encodeURIComponent(target)}&key=${k.shodan}`
      : `https://api.shodan.io/shodan/host/${encodeURIComponent(target)}?key=${k.shodan}`;
    return getJson(url);
  }
  if (source === 'virustotal') {
    if (!k.virustotal) throw new Error('no virustotal key');
    const ep = type === 'ip' ? 'ip_addresses' : type === 'url' ? 'urls' : type === 'file' ? 'files' : 'domains';
    return getJson(`https://www.virustotal.com/api/v3/${ep}/${encodeURIComponent(target)}`, { 'x-apikey': k.virustotal });
  }
  if (source === 'censys') {
    if (!k.censys) throw new Error('no censys key');
    // New Censys Platform: bearer token. Old Search v2: id:secret basic auth.
    if (k.censys.includes(':')) {
      const tok = Buffer.from(k.censys).toString('base64');
      return getJson(`https://search.censys.io/api/v2/hosts/${encodeURIComponent(target)}`, { Authorization: `Basic ${tok}` });
    }
    return getJson(`https://api.platform.censys.io/v3/global/asset/host/${encodeURIComponent(target)}`, { Authorization: `Bearer ${k.censys}` });
  }
  if (source === 'pdns') { // CIRCL passive DNS — no key
    return getJson(`https://www.circl.lu/pdns/query/${encodeURIComponent(target)}`);
  }
  throw new Error(`unknown source "${source}" (use shodan | virustotal | censys | pdns)`);
}

// ---------- MCP tool handlers ----------
export const LLM_TOOLS = {
  llm_providers: async () => summary(),
  llm_health: async (a = {}) => {
    const mode = a.mode === 'list' ? 'list' : 'chat';
    if (a.provider && PARKED[a.provider]) { const x = await testParked(a.provider); return { working: x.ok ? 1 : 0, of: 1, working_providers: x.ok ? [a.provider] : [], results: [x] }; }
    const names = a.provider ? [resolveProvider(a.provider) || a.provider] : Object.keys(PROVIDERS);
    for (const n of names) if (!PROVIDERS[n]) throw new Error(`unknown provider "${n}"`);
    const r = await Promise.all(names.map(n => health(n, { mode, explicit: !!a.provider })));
    const ok = r.filter(x => x.ok).map(x => x.provider);
    return { working: ok.length, of: r.length, working_providers: ok, results: r };
  },
  llm_complete: async (a = {}) => {
    if (!a.prompt && !a.messages) throw new Error('give prompt (or messages)');
    const r = await complete({ task: a.task, provider: a.provider, model: a.model, prompt: a.prompt, messages: a.messages, system: a.system, max_tokens: a.max_tokens, timeoutMs: a.timeoutMs });
    return { provider: r.provider, model: r.model, text: r.text, tokens: r.usage, fell_back_past: r.tried };
  },
  llm_fanout: async (a = {}) => {
    if (!a.prompt && !a.messages) throw new Error('give prompt (or messages)');
    return fanout({ prompt: a.prompt, messages: a.messages, system: a.system, providers: a.providers, n: a.n, max_tokens: a.max_tokens, timeoutMs: a.timeoutMs, includePaid: a.includePaid });
  },
  intel_lookup: async (a = {}) => {
    if (!a.source || !a.target) throw new Error('give source (shodan|virustotal|censys|pdns) and target');
    return intelLookup(a);
  },
};
