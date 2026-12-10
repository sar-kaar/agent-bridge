// INFIX ZERO bridge — lets any agent discover and query the sealed, offline bug-hunting model.
// ZERO runs in an isolated Docker container (no network egress) exposing ONE loopback MCP port.
// These tools are the ONLY way in. ZERO advises; it never acts — the calling agent does the acting,
// under the user, against authorized in-scope targets only.
const ZERO_URL = process.env.ZERO_URL || 'http://127.0.0.1:8900';

async function hit(path, { method = 'GET', body, timeout = 120000 } = {}) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeout);
  try {
    const r = await fetch(ZERO_URL + path, {
      method, signal: ac.signal,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
    return { ok: r.ok, status: r.status, json };
  } finally { clearTimeout(t); }
}

const DOWN = `INFIX ZERO is not reachable at ${ZERO_URL}. It is an opt-in local container; start it with:\n` +
  `  docker compose -f ~/tools/infix-zero/container/compose.yml up -d\n` +
  `Then zero_status should report up. (If no model is mounted yet, run the Kaggle bootstrap first.)`;

export async function zeroStatus() {
  try {
    const { ok, json } = await hit('/health', { timeout: 5000 });
    if (!ok) return `INFIX ZERO responded but unhealthy: ${JSON.stringify(json)}`;
    return `INFIX ZERO is UP at ${ZERO_URL}. model_present=${json.model_present}. ` +
      (json.model_present ? 'Ready: use zero_ask.' : 'No brain mounted yet — run the Kaggle bootstrap and quantize into models/active.gguf.');
  } catch {
    return DOWN;
  }
}

export async function zeroAsk(a = {}) {
  if (!a || !String(a.task || '').trim()) throw new Error('task is required');
  if (a.scopeOk !== true) {
    return 'refused locally: pass scopeOk:true to assert the target is in an AUTHORIZED program scope. ' +
      'INFIX ZERO only assists authorized bug-bounty/pentest/CTF testing of in-scope assets.';
  }
  let res;
  try {
    res = await hit('/infer', { method: 'POST', timeout: (a.timeout || 120) * 1000,
      body: { task: String(a.task), context: String(a.context || ''), scope_ok: true,
              max_tokens: Math.min(Math.max(a.maxTokens || 1024, 16), 4096) } });
  } catch { return DOWN; }
  const j = res.json || {};
  if (j.refused) return `INFIX ZERO refused: ${j.reason}`;
  if (j.note) return `INFIX ZERO (no brain yet): ${j.note}. Echo: ${j.echo ?? ''}`;
  return j.text ?? JSON.stringify(j);
}

export const ZERO_TOOLS = { zero_status: zeroStatus, zero_ask: zeroAsk };
