// Shared state for every agent-bridge / orchestrator process: where it lives, how it is written, who used what.
//
// State used to live in ~/.cache/agent-bridge. A cache cleaner wiped it, and with it every job, lane score and worker
// health mark, so it now lives in ~/.local/state/agent-bridge (AGENT_BRIDGE_STATE_DIR overrides).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scrub } from './scrub.mjs';

const HOME = os.homedir();
const OLD = path.join(HOME, '.cache', 'agent-bridge');
export const STATE = process.env.AGENT_BRIDGE_STATE_DIR || path.join(HOME, '.local', 'state', 'agent-bridge');
if (!process.env.AGENT_BRIDGE_STATE_DIR) for (const n of ['provider-usage.json', 'lane-stats.json', 'agent-health.json']) {
  const from = path.join(OLD, n), to = path.join(STATE, n);
  try { if (fs.existsSync(from) && !fs.existsSync(to)) { fs.mkdirSync(STATE, { recursive: true, mode: 0o700 }); fs.copyFileSync(from, to); } } catch {}
}

// Several agents run their own server process at once: write to a temp file and rename, so none reads a half-written file.
export function writeJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 }); fs.renameSync(tmp, file);
  } catch {}
}
export function readJson(file, dflt = null) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return dflt; } }

// Are we running inside a worker the orchestrator started? The env flag alone is not enough: Codex and Cline start
// their MCP servers with a cleaned environment, so the flag never arrives. Look at the parent processes too.
let nested = null;
export function isNested() {
  if (nested !== null) return nested;
  const FLAG = 'AGENT_BRIDGE_NO_ORCHESTRATOR=1';
  if (process.env.AGENT_BRIDGE_NO_ORCHESTRATOR === '1') return (nested = true);
  let pid = process.ppid;
  for (let i = 0; i < 15 && pid > 1; i++) {
    try { if (fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(FLAG)) return (nested = true); } catch {}
    try { pid = Number(/^PPid:\s*(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))[1]); } catch { break; }
  }
  return (nested = false);
}

// ---------- usage log: one line per tool call, no arguments and no results ----------
const LOG = path.join(STATE, 'usage.jsonl');
const MAX_LOG = 5 * 1024 * 1024;
export function logUse({ client, server, tool, ok, ms, error }) {
  if (process.env.AGENT_BRIDGE_NO_USAGE_LOG === '1') return;
  try {
    fs.mkdirSync(STATE, { recursive: true, mode: 0o700 });
    try { if (fs.statSync(LOG).size > MAX_LOG) fs.renameSync(LOG, LOG + '.1'); } catch {}
    const e = { t: Date.now(), client: client || 'unknown', server, tool, ok, ms, pid: process.pid };
    // error class only: first line, no URLs, quoted page text or secrets
    if (error) e.error = scrub(String(error).split('\n')[0]).text.replace(/\bhttps?:\/\/\S+/g, '<url>').replace(/"[^"]*"/g, '"…"').replace(/\{.*\}/g, '{…}').replace(/\d+/g, 'N').slice(0, 120);
    fs.appendFileSync(LOG, JSON.stringify(e) + '\n', { mode: 0o600 });
  } catch {}
}
export function usageReport({ days = 7, client } = {}) {
  const since = Date.now() - Math.max(1, Number(days) || 7) * 86400000; const by = {};
  for (const f of [LOG + '.1', LOG]) {
    let txt = ''; try { txt = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of txt.split('\n')) {
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e.t < since || (client && e.client !== client)) continue;
      const c = by[e.client] ||= { sessions: new Set(), orchestrator: 0, bridge: 0, failed: 0, tools: {}, errors: {}, last: 0 };
      c.sessions.add(e.pid); c.last = Math.max(c.last, e.t); c.tools[e.tool] = (c.tools[e.tool] || 0) + 1;
      if (e.server === 'orchestrator') c.orchestrator++; else c.bridge++;
      if (!e.ok) { c.failed++; const k = `${e.tool}: ${e.error || 'error'}`; c.errors[k] = (c.errors[k] || 0) + 1; }
    }
  }
  const top = (o, n) => Object.fromEntries(Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n));
  return { days: Number(days) || 7, clients: Object.fromEntries(Object.entries(by).map(([k, c]) => [k, { sessions: c.sessions.size, orchestrator_calls: c.orchestrator,
    bridge_calls: c.bridge, failed: c.failed, last_used: new Date(c.last).toISOString(), top_tools: top(c.tools, 8), top_errors: top(c.errors, 5) }])),
    log: LOG };
}
