// Orchestrator: delegate work to other local CLI agents, each on its OWN model/credentials.
//
// We only shell out to agents the user already installed and configured; they read their own API keys from their
// own configs. No key, token or credential is ever read, stored or passed by agent-bridge. Workers are spawned with
// AGENT_BRIDGE_NO_ORCHESTRATOR=1, and the orchestrator tools are hidden under that flag, so a worker cannot spawn
// more workers (one level deep, no runaway fan-out).
//
// Safety rails (each one exists because a real run went wrong without it):
//  - isolation: by default a worker runs in an EMPTY scratch folder holding only the files the caller lists, so it
//    cannot read private files that happen to sit in the project folder. Its output is copied back afterwards.
//  - snapshots: every file a worker's output overwrites is backed up first (isolated mode), or the whole project is
//    snapshotted before the worker starts (isolate:false). agent_restore puts the previous versions back.
//  - check: an optional shell command (syntax check / self-test) must pass before a job counts as "done".
//  - fallback: when a worker's backend is down (rate limit, "high demand", usage limit, not installed), the task
//    moves to the next agent automatically.
//  - follow-ups: agent_send continues the SAME worker session, so fixes don't need the context repeated.
//  - agent_run_all: same task on several workers, answers side by side, for cross-checking.

import { scrub } from './scrub.mjs';
import { STATE, writeJson, isNested } from './state.mjs';
import { block, unblock, blocked, classifyLimit } from './limits.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync, execFile } from 'node:child_process';

const HOME = os.homedir();
const NO_ORCH = isNested();
const JOBS_DIR = process.env.AGENT_BRIDGE_JOBS_DIR || path.join(STATE, 'agent-jobs');
const nap = (ms) => new Promise(r => setTimeout(r, ms));
const expand = (p) => path.resolve(String(p).replace(/^~(?=\/|$)/, HOME));
const clamp = (v, lo, hi, dflt) => Math.min(Math.max(v === undefined || v === null || isNaN(+v) ? dflt : +v, lo), hi);

// cwd handling differs per agent (verified on the system): opencode's `run` talks to a shared background service with
// its OWN directory and ignores the spawn cwd, so it needs --standalone (a private server in the spawn cwd);
// kilo/kilocode take an explicit --dir; cline and clixad honour the spawn cwd directly.
// `session`: how a follow-up continues the same conversation. opencode lets us choose the id up front (must start
// with "ses"); kilo/cline ids are looked up after the run; clixad resumes the last session in the folder.
const OPENCODE_MODEL = process.env.AGENT_BRIDGE_OPENCODE_MODEL ?? 'openrouter/recursive/flint-v1.1:free';
const OPENCODE_MODEL_ARGS = OPENCODE_MODEL ? ['-m', OPENCODE_MODEL] : [];
// A worker must not start more workers or drive the user's real browser, so switch both of our servers off for it.
export const CODEX_NO_MCP = ['-c', 'mcp_servers.orchestrator.enabled=false', '-c', 'mcp_servers.agent-bridge.enabled=false'];
const AGENTS = {
  // Without -m, opencode's default free model can be out of quota while others still answer; pin one (override with
  // AGENT_BRIDGE_OPENCODE_MODEL, e.g. opencode/deepseek-v4.1-flash-free; set it to "" to use opencode's own default).
  opencode: { bin: 'opencode', args: (task, cwd, sid) => ['run', '--standalone', ...OPENCODE_MODEL_ARGS, ...(sid ? ['-s', sid] : []), task], presetSession: () => 'ses_ab' + crypto.randomBytes(10).toString('hex') },
  kilo:     { bin: 'kilo',     args: (task, cwd, sid) => ['run', '--dir', cwd, ...(sid ? ['-s', sid] : []), task], findSession: 'kilo' },
  kilocode: { bin: 'kilocode', args: (task, cwd, sid) => ['run', '--dir', cwd, ...(sid ? ['-s', sid] : []), task], findSession: 'kilo' },
  // cline 3.x cannot resume a session headlessly (--id always opens the interactive TUI and ignores the prompt),
  // so its follow-ups run fresh in the same workspace with the earlier task restated (resumable: false).
  cline:    { bin: 'cline',    args: (task, cwd, sid) => [task, '--json'], findSession: 'cline', resumable: false },   // yolo/act mode by default
  // codex: the user's own OpenAI/ChatGPT login; exec is headless, workspace-write sandbox keeps it in the job folder.
  codex:    { bin: 'codex',    args: (task, cwd, sid) => ['exec', ...CODEX_NO_MCP, '--skip-git-repo-check', '-s', 'workspace-write', '-C', cwd, ...(sid ? ['resume', sid] : []), task], findSession: 'codex' },
  // Antigravity CLI (Google login). Runs its own tools without asking, like the other workers here.
  agy:      { bin: 'agy',      args: (task, cwd, sid) => ['--dangerously-skip-permissions', '-p', task], resumable: false },   // its --continue takes the newest conversation of any folder: wrong with parallel jobs
  clixad:   { bin: 'clixad',   args: (task, cwd, sid) => [...(sid ? ['--continue'] : []), '-p', task], dirSession: true },        // READ-ONLY tools, ad-funded
};
const ALL_AGENTS = Object.keys(AGENTS);
// Lead with the agents proven reliable in practice (kilo, cline); keep opencode LAST — it frequently
// hits "Free usage limit reached" and the router then wastes a cycle moving the job off it (override with
// AGENT_BRIDGE_FALLBACK, comma-separated).
// kilocode is the SAME binary as kilo (same account, same quota), so it is not a separate fallback lane.
const DEFAULT_FALLBACK = (process.env.AGENT_BRIDGE_FALLBACK?.split(',').map(s => s.trim()).filter(Boolean))
  || ['kilo', 'agy', 'codex', 'opencode', 'cline'];
const SAME_BACKEND = { kilocode: 'kilo', kilo: 'kilocode' };

// ---------- agent health memory ----------
// When a worker's backend says it is down ("Free usage limit reached", "Out of credits", 429…), remember it for
// DOWN_TTL so the next jobs skip it up front instead of each wasting a spawn + fallback cycle on it (opencode failed
// 8 of 8 jobs this way). A successful job clears the mark. AGENT_BRIDGE_DOWN_TTL=0 disables the memory.
const DOWN_TTL = clamp(process.env.AGENT_BRIDGE_DOWN_TTL, 0, 86400, 1800) * 1000;
// The pause comes from lib/limits.mjs: the reset time the agent prints ("try again in 3 days"), or a growing one.
export function markDown(agent, why, text = why) { if (DOWN_TTL) block(`cli:${agent}`, { ...classifyLimit(0, null, text), why: short(why, 160) }); }
function markUp(agent) { unblock(`cli:${agent}`); }
export function downInfo(agent) { if (!DOWN_TTL) return null; const b = blocked(`cli:${agent}`); return b && !b.due ? b : null; }   // pause over: simply try it again

const JOBS = new Map();
const GROUPS = new Map();
let jobSeq = 0, groupSeq = 0;

const isActive = (j) => j.status === 'running' || j.status === 'checking';
// Resolve a worker CLI: PATH first, then the folders installers commonly use but that a client's PATH may lack
// (an MCP server started by a GUI app or a non-login shell often has no ~/.opencode/bin or ~/.local/bin).
const EXTRA_BIN_DIRS = [path.join(HOME, '.opencode', 'bin'), path.join(HOME, '.local', 'bin'), path.join(HOME, '.bun', 'bin'),
  path.join(HOME, '.npm-global', 'bin'), path.join(HOME, '.cargo', 'bin'), '/usr/local/bin', '/opt/homebrew/bin'];
const BIN_CACHE = new Map();
export function resolveBin(bin) {
  if (BIN_CACHE.has(bin)) return BIN_CACHE.get(bin);
  let hit = null;
  try { hit = execFileSync('which', [bin], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch {}
  if (!hit) for (const d of EXTRA_BIN_DIRS) { const f = path.join(d, bin); try { fs.accessSync(f, fs.constants.X_OK); hit = f; break; } catch {} }
  if (hit) BIN_CACHE.set(bin, hit);   // cache hits only: a CLI installed later is still found
  return hit;
}
const installed = (bin) => !!resolveBin(bin);

// ---------- output cleaning ----------
const ANSI_RE = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
export function stripAnsi(s) {
  // drop colour/cursor codes; for carriage-return progress lines keep only what was drawn last
  return String(s).replace(ANSI_RE, '').split('\n').map(l => { const i = l.lastIndexOf('\r', l.length - 2); return (i >= 0 ? l.slice(i + 1) : l).replace(/\r$/, ''); }).join('\n');
}
const short = (v, n = 160) => { let s = typeof v === 'string' ? v : JSON.stringify(v); if (s === undefined) return ''; s = s.replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };

// cline --json is a raw event stream. Turn it into a readable transcript as it arrives: reasoning, tool calls and
// their results, then the final answer. Unknown event types are ignored; non-JSON lines (stderr) pass through.
export function clineEventsToText(raw) {
  const out = []; let reasoning = '', text = '', final = '';
  const flush = () => {
    if (reasoning.trim()) { const r = reasoning.trim(); out.push('💭 ' + (r.length > 600 ? r.slice(0, 600) + '…' : r)); }
    if (text.trim()) out.push(text.trim());
    reasoning = ''; text = '';
  };
  for (const line of String(raw).split('\n')) {
    const t = line.trim(); if (!t) continue;
    if (t[0] !== '{') { flush(); out.push(stripAnsi(t)); continue; }
    let o; try { o = JSON.parse(t); } catch { continue; }
    if (o.type === 'run_result') { if (typeof o.text === 'string') final = o.text; continue; }
    if (o.type === 'error' || o.error) { flush(); out.push('✖ ' + short(o.message || o.error, 400)); continue; }
    if (o.type !== 'agent_event' || !o.event) continue;
    const e = o.event, ct = e.contentType;
    const piece = e.text ?? e.content ?? e.delta;
    if (e.type === 'content_start') {
      if (ct === 'reasoning') reasoning += e.reasoning || '';
      else if (ct === 'tool') { flush(); out.push(`→ ${e.toolName || 'tool'}(${short(e.input)})`); }
      else if (typeof piece === 'string') text += piece;
    } else if (e.type === 'content_end') {
      if (ct === 'reasoning') { if (typeof e.reasoning === 'string') reasoning = e.reasoning; flush(); }
      else if (ct === 'tool') out.push(`  ← ${short(e.error ?? e.output, 300)}`);
      else { if (typeof piece === 'string' && piece.length >= text.length) text = piece; flush(); }
    } else if (e.type === 'done') { flush(); if (typeof e.text === 'string') final = e.text; }
    else if (e.type === 'error') { flush(); out.push('✖ ' + short(e.message || e.error, 400)); }
  }
  flush();
  if (final.trim()) out.push('--- final answer ---\n' + final.trim());
  return out.join('\n');
}

function readLog(job) {
  let s = ''; try { s = fs.readFileSync(job.logPath, 'utf8'); } catch { return ''; }
  if (job.agent === 'cline') return clineEventsToText(s);
  s = stripAnsi(s);
  if (job.agent === 'clixad') s = s.replace(/^\s*\[[^\]\n]*(credits|balance|step\(s\)|waived)[^\]\n]*\]\s*$/gm, '').replace(/^\s*assistant\s*/i, '');  // ad/credit chrome
  return s.trimEnd();
}
function jobLog(job, maxChars = 8000) {
  const s = readLog(job);
  return s.length > maxChars ? '…(earlier output trimmed)\n' + s.slice(-maxChars) : s;
}

// Heuristic: did the worker DECLINE / flag the task rather than do it? A hint only — never used to bypass anything.
export function looksLikeRefusal(t) {
  if (!t) return false;
  const s = String(t).toLowerCase();
  return /(i (can('| ?)?t|cannot|can not|won'?t|am (unable|not able)) (help|assist|comply|do (that|this)|continue|proceed|provide|create|write))|(against (my |our )?(policy|policies|guidelines|terms))|(i (must|have to|will) (decline|refuse|not))|(not (comfortable|able|allowed) to (help|assist|do|continue))|((this|the) (request|task|content|activity) (is|appears|seems|looks|may be).{0,40}(harmful|malicious|unsafe|disallowed|unethical|illegal|inappropriate|not allowed))|(flagged (as|for|due))|(violates .{0,25}(policy|guidelines|terms))/.test(s);
}
// The worker's BACKEND is unavailable (not the task's fault). Several CLIs print this and still exit 0 — e.g.
// opencode "Error: Free usage limit reached", clixad "down due to high demand" — so we read the tail of the output.
const DOWN_RE = /(high demand|overloaded|over capacity|temporarily unavailable|service unavailable|try again later|rate.?limit(ed| exceeded| reached)?|too many requests|usage limit|quota (exceeded|reached)|insufficient (credits|balance|quota)|out of credits|no credits|requires more credits|can only afford|signed out|model (is )?not supported|model not found|\b(http|status|error)[ :]*(429|500|502|503|504|529)\b|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|fetch failed|network error|not (logged|signed) in|please (log ?in|sign in)|invalid api key|unauthorized)/i;
// A worker that exited 0 normally did its job, and its answer may well TALK about "rate limits" or "unauthorized"
// (security work does all the time). So on exit 0 only an error-looking line counts, or an output that is nothing but
// a short error message.
export function downReason(output, code = 1) {
  const lines = String(output).split('\n').filter(l => l.trim());
  // cline ends with one huge JSON line holding its whole model catalogue: do not search inside such lines
  const tail = lines.filter(l => l.length < 2000).slice(-15);
  const strict = code === 0 && lines.join('\n').length > 400;
  const hit = tail.find(l => DOWN_RE.test(l) && (!strict || /^\s*(✖|✗|\[?(fatal|error)\b)/i.test(l)));
  return hit ? short(hit, 200) : '';
}

// A dropped connection / network timeout mid-task (as opposed to a backend that refuses work): the worker had made
// progress, so we resume the SAME session once instead of failing or starting over elsewhere.
const TRANSIENT_RE = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_SOCKET|socket (connection )?(was )?(closed|hang ?up)|connection (was )?(reset|closed unexpectedly|terminated)|fetch failed|network (error|is unreachable)|stream (ended|closed|terminated) unexpectedly|premature close|request timed out/i;
export function transientReason(output) {
  const tail = String(output).split('\n').filter(l => l.trim()).slice(-8);
  const hit = tail.find(l => TRANSIENT_RE.test(l));
  return hit ? short(hit, 200) : '';
}
const RESUME_MSG = 'Your connection to the model dropped in the middle of this task. Continue exactly where you left off and finish it. Re-check the current state of the files first; do not start over.';

// ---------- files: walking, hashing, sensitive-file detection ----------
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.cache', '.next', 'target', '.tox', '.mypy_cache', '.pytest_cache']);
const SENSITIVE_RE = /(^|[._-])(env|secrets?|credentials?|tokens?|passwords?|passwd|cookies?|sessions?|dump|handoff|id_rsa|id_ed25519|id_ecdsa|private)([._-]|$)|\.(pem|key|p12|pfx|har|kdbx|sqlite3?|db|jsonl|ovpn|keystore|jks)$|^\.env/i;
const BIG_FILE = 5 * 1024 * 1024;

function walk(root, { maxFiles = 20000, maxDepth = 64, skipDot = null } = {}) {
  const files = []; let truncated = false;
  const rec = (dir, rel, depth) => {
    if (depth > maxDepth || truncated) return;
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const r = rel ? rel + '/' + e.name : e.name;
      if (skipDot && e.name.startsWith('.') && !skipDot(r)) continue;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) rec(path.join(dir, e.name), r, depth + 1); }
      else if (e.isFile()) { if (files.length >= maxFiles) { truncated = true; return; } files.push(r); }
    }
  };
  rec(root, '', 0);
  return { files, truncated };
}
function sig(p) {
  let st; try { st = fs.statSync(p); } catch { return null; }
  if (st.size > BIG_FILE) return `big:${st.size}:${st.mtimeMs}`;
  return crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex');
}
function copyFile(src, dst) { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); }
function moveFile(src, dst) { fs.mkdirSync(path.dirname(dst), { recursive: true }); try { fs.renameSync(src, dst); } catch { fs.copyFileSync(src, dst); fs.rmSync(src, { force: true }); } }

// Files in `dir` a worker could read that look private (session dumps, .env, keys, cookies, HARs, DBs) or are huge.
export function sensitiveFiles(dir, limit = 12) {
  const hits = []; let total = 0;
  const { files } = walk(dir, { maxFiles: 5000, maxDepth: 3 });
  for (const rel of files) {
    const base = path.basename(rel); let size = 0;
    try { size = fs.statSync(path.join(dir, rel)).size; } catch {}
    total += size;
    if (SENSITIVE_RE.test(base)) hits.push(`${rel} (looks private)`);
    else if (size > 20 * 1024 * 1024) hits.push(`${rel} (${Math.round(size / 1048576)} MB)`);
    if (hits.length >= limit) break;
  }
  return { hits, total };
}

// ---------- workspace prep: isolated scratch folder, or a snapshot of the real folder ----------
function relInside(base, p) {
  const abs = path.resolve(base, String(p).replace(/^~(?=\/|$)/, HOME));
  const rel = path.relative(base, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`files: "${p}" must be inside cwd (${base})`);
  return { abs, rel: rel.split(path.sep).join('/') };
}
function manifestOf(root, skipDot) {
  const m = {}; for (const rel of walk(root, { skipDot }).files) m[rel] = sig(path.join(root, rel));
  return m;
}
function prepIsolated(job, a) {
  const work = path.join(job.dir, 'work'); fs.mkdirSync(work, { recursive: true });
  const listed = [];
  for (const f of [].concat(a.files || [])) {
    const { abs, rel } = relInside(job.cwd, f);
    if (!fs.existsSync(abs)) throw new Error(`files: "${f}" does not exist in ${job.cwd}`);
    const st = fs.statSync(abs);
    if (st.isDirectory()) fs.cpSync(abs, path.join(work, rel), { recursive: true, filter: (s) => !SKIP_DIRS.has(path.basename(s)) });
    else copyFile(abs, path.join(work, rel));
    listed.push(rel);
    for (const r of st.isDirectory() ? walk(abs, { maxDepth: 4 }).files.map(x => rel + '/' + x) : [rel])
      if (SENSITIVE_RE.test(path.basename(r))) job.warnings.push(`you passed "${r}", which looks private — the worker (an external model) can read it`);
  }
  // the worker is an external model: strip session ids / cookies / tokens / keys from the COPIES it gets (never from the real files)
  job.scrubbedFiles = [];
  if (process.env.AGENT_BRIDGE_NO_SCRUB !== '1') for (const rel of Object.keys(manifestOf(work))) {
    try {
      const fp = path.join(work, rel); const st = fs.statSync(fp); if (st.size > 2_000_000) continue;
      const buf = fs.readFileSync(fp); if (buf.includes(0)) continue;   // binary
      const r = scrub(buf.toString('utf8')); if (r.hits.length) { fs.writeFileSync(fp, r.text); job.scrubbedFiles.push(rel); }
    } catch {}
  }
  if (job.scrubbedFiles.length) job.warnings.push(`secrets/tokens/session ids were redacted in the worker's COPY of: ${list(job.scrubbedFiles, 8)} (your real files are untouched and are never overwritten with redactions)`);
  const inputs = new Set(Object.keys(manifestOf(work)));
  const keepDot = (r) => [...inputs].some(i => i === r || i.startsWith(r + '/'));
  job.ws = { work, cwd: job.cwd, base: manifestOf(work), keepDot, listed };
}
function prepInPlace(job) {
  if (path.resolve(job.cwd) === path.resolve(HOME)) throw new Error('isolate:false needs a project cwd, not your home folder (it would expose and snapshot everything in it).');
  const { hits } = sensitiveFiles(job.cwd);
  if (hits.length) job.warnings.push(`the worker runs IN ${job.cwd} and can read everything there, including: ${hits.join(', ')}. Prefer the default isolated mode (files:[...]) or move these out first.`);
  // snapshot: copy every file (≤5 MB) so agent_restore can undo whatever the worker does
  const snapDir = path.join(job.dir, 'snapshot');
  const { files, truncated } = walk(job.cwd, { maxFiles: 20000 });
  const manifest = {}; let bytes = 0, partial = truncated;
  for (const rel of files) {
    const p = path.join(job.cwd, rel); const s = sig(p); manifest[rel] = { sig: s, backed: false };
    if (s && !s.startsWith('big:') && bytes < 300 * 1048576) { try { copyFile(p, path.join(snapDir, rel)); manifest[rel].backed = true; bytes += fs.statSync(p).size; } catch {} }
    else partial = true;
  }
  job.snapshot = { dir: snapDir, manifest, partial };
  if (partial) job.warnings.push('the snapshot is partial (very large folder or files over 5 MB) — those files cannot be restored if the worker changes them.');
}
// isolated: files the worker created or changed relative to what is already synced with the real folder
function workspaceChanges(job) {
  const { work, base, keepDot } = job.ws;
  const out = [];
  for (const rel of walk(work, { skipDot: keepDot }).files) {
    const s = sig(path.join(work, rel));
    if (base[rel] !== s) out.push({ rel, kind: base[rel] === undefined ? 'added' : 'modified', sig: s });
  }
  return out;
}
// in place: what changed in the real folder compared with the snapshot taken before the worker started
function snapshotChanges(job) {
  const { manifest } = job.snapshot; const out = []; const seen = new Set();
  for (const rel of walk(job.cwd, { maxFiles: 40000 }).files) {
    seen.add(rel); const s = sig(path.join(job.cwd, rel));
    if (!manifest[rel]) out.push({ rel, kind: 'added', post: s });
    else if (manifest[rel].sig !== s) out.push({ rel, kind: 'modified', post: s, backed: manifest[rel].backed });
  }
  for (const rel of Object.keys(manifest)) if (!seen.has(rel)) out.push({ rel, kind: 'deleted', post: null, backed: manifest[rel].backed });
  return out;
}
// copy an isolated job's output into the real folder, backing up each file it overwrites first
function applyChanges(job, changes) {
  const backup = path.join(job.dir, 'backup'); const applied = [];
  for (const c of changes) {
    // never write a redacted copy over a real file: a worker that edited a scrubbed file keeps its result in the workspace
    if ((job.scrubbedFiles || []).includes(c.rel) && /\[REDACTED:/.test(fs.readFileSync(path.join(job.ws.work, c.rel), 'utf8'))) { job.notes.push(`not copied back: ${c.rel} contains redaction markers (edit applied only in the workspace)`); continue; }
    const dst = path.join(job.cwd, c.rel); const existed = fs.existsSync(dst);
    if (existed) copyFile(dst, path.join(backup, c.rel));
    copyFile(path.join(job.ws.work, c.rel), dst);
    applied.push({ rel: c.rel, existed, post: sig(dst) });
    job.ws.base[c.rel] = c.sig;
  }
  job.applied = (job.applied || []).concat(applied); persistJob(job);
  return applied;
}

// ---------- job lifecycle ----------
function newJob(a, agent) {
  fs.mkdirSync(JOBS_DIR, { recursive: true });
  const id = String(++jobSeq);
  const dir = path.join(JOBS_DIR, `${process.pid}-${id}`); fs.mkdirSync(dir, { recursive: true });
  const job = {
    id, agent, task: String(a.task), dir, logPath: path.join(dir, 'out.log'), status: 'running', started: Date.now(), code: null,
    cwd: a.cwd ? expand(a.cwd) : HOME, isolate: a.isolate !== false, check: a.check ? String(a.check) : '',
    checkTimeout: clamp(a.checkTimeout, 5, 900, 180), stallSecs: clamp(a.stallSecs, 30, 3600, 150),
    timeoutS: clamp(a.timeout, 30, 7200, 1800), warnings: [], notes: [], opts: { ...a },
  };
  job.apply = a.apply !== false && !!a.cwd;   // no cwd given → nowhere sensible to copy back; output stays in the workspace
  return job;
}
function prepJob(job, a, parent) {
  if (!fs.existsSync(job.cwd)) throw new Error(`cwd does not exist: ${job.cwd}`);
  if (parent) {   // follow-up: continue in the parent's folder
    if (job.isolate) job.ws = parent.ws;
    else prepInPlace(job);
    return;
  }
  if (job.isolate) prepIsolated(job, a); else prepInPlace(job);
}
const workDir = (job) => job.isolate ? job.ws.work : job.cwd;
function isolatedPreamble(job) {
  const l = job.ws.listed;
  return `[agent-bridge] You are working in an isolated scratch folder (${job.ws.work}). ` +
    (l.length ? `It contains only: ${l.join(', ')}. ` : 'It starts empty. ') +
    'Create or edit files here using relative paths; they are copied back to the project when you finish.\n\n';
}

function spawnCli(job, task) {
  const spec = AGENTS[job.agent];
  const cwd = workDir(job);
  const fd = fs.openSync(job.logPath, 'a');
  // PWD too: spawn({cwd}) leaves the inherited PWD stale and some agents (opencode) read $PWD, not the real cwd.
  const env = { ...process.env, PWD: cwd, AGENT_BRIDGE_NO_ORCHESTRATOR: '1', NO_COLOR: '1', FORCE_COLOR: '0' };
  const child = spawn(resolveBin(spec.bin) || spec.bin, spec.args(task, cwd, job.session), { cwd, env, stdio: ['ignore', fd, fd], detached: true });
  job.pid = child.pid;
  child.on('exit', (code, signal) => { try { fs.closeSync(fd); } catch {} finalize(job, code, signal).catch(e => { job.status = 'failed'; job.error = String(e.message || e); job.ended = Date.now(); }); });
  child.on('error', (e) => { try { fs.closeSync(fd); } catch {} if (job.status === 'running') { job.status = 'failed'; job.error = String(e.message || e); job.unavailable = true; job.ended = Date.now(); tryFallback(job); } });
  job.timer = setTimeout(() => { killJob(job); if (isActive(job)) { job.status = 'timeout'; job.ended = Date.now(); persistJob(job); } }, job.timeoutS * 1000);
}
function killJob(job) {
  if (job.pid) { try { process.kill(-job.pid, 'SIGKILL'); } catch {} try { process.kill(job.pid, 'SIGKILL'); } catch {} }
  if (job.checkPid) { try { process.kill(-job.checkPid, 'SIGKILL'); } catch {} }
  if (job.tmux) { try { execFileSync('tmux', ['kill-session', '-t', job.tmux], { stdio: 'ignore' }); } catch {} }
}

function execJson(bin, args) {
  return new Promise((res) => execFile(bin, args, { encoding: 'utf8', timeout: 15000, maxBuffer: 8 * 1048576 }, (err, out) => { try { res(JSON.parse(out)); } catch { res(null); } }));
}
// Find the session id a kilo/cline run created, so agent_send can continue it.
async function discoverSession(job) {
  const spec = AGENTS[job.agent]; if (!spec || job.session) return;
  const dir = workDir(job);
  if (spec.findSession === 'kilo') {
    const list = await execJson(resolveBin(spec.bin) || spec.bin, ['session', 'list', '--format', 'json', '-n', '30']);
    const hit = (list || []).filter(s => s && s.directory === dir && s.created >= job.started - 5000).sort((x, y) => y.created - x.created)[0];
    if (hit) job.session = hit.id;
  } else if (spec.findSession === 'cline') {
    const list = await execJson(resolveBin(spec.bin) || spec.bin, ['history', '--json', '--limit', '30']);
    const hit = (list || []).find(s => s && s.pid === job.pid) ||
      (list || []).filter(s => s && s.cwd === dir && Date.parse(s.startedAt) >= job.started - 5000).sort((x, y) => Date.parse(y.startedAt) - Date.parse(x.startedAt))[0];
    if (hit) job.session = hit.sessionId;
  } else if (spec.findSession === 'codex') {   // codex prints "session id: <uuid>" in its header
    try { const m = /session id: ([0-9a-f-]{36})/.exec(fs.readFileSync(path.join(job.dir, 'out.log'), 'utf8')); if (m) job.session = m[1]; } catch {}
  } else if (spec.dirSession) job.session = 'last-in-folder';
}

function runCheck(job) {
  return new Promise((resolve) => {
    const out = [];
    const child = spawn('sh', ['-c', job.check], { cwd: workDir(job), env: { ...process.env, AGENT_BRIDGE_NO_ORCHESTRATOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    job.checkPid = child.pid;
    child.stdout.on('data', d => out.push(d)); child.stderr.on('data', d => out.push(d));
    const t = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, job.checkTimeout * 1000);
    child.on('error', (e) => { clearTimeout(t); resolve({ ok: false, code: null, out: String(e.message || e) }); });
    child.on('exit', (code, signal) => { clearTimeout(t); job.checkPid = null; const s = stripAnsi(Buffer.concat(out).toString('utf8'));
      resolve({ ok: code === 0, code, signal, out: s.length > 3000 ? '…' + s.slice(-3000) : s }); });
  });
}

async function finalize(job, code, signal) { try { await finalizeInner(job, code, signal); } finally { persistJob(job); } }
async function finalizeInner(job, code, signal) {
  job.code = code; job.signal = signal;
  if (job.timer) clearTimeout(job.timer);
  if (job.status !== 'running') { job.ended = job.ended || Date.now(); return; }   // stopped / timed out meanwhile
  const out = readLog(job);
  const down = downReason(out, code);
  if (code !== 0 && !down && !job.resumedFrom && job.opts.autoResume !== false) {
    const flaky = transientReason(out);
    if (flaky) {
      await discoverSession(job).catch(() => {});
      if (job.session || AGENTS[job.agent].resumable === false) {
        job.status = 'failed'; job.error = `connection to the model dropped: ${flaky}`; job.ended = Date.now();
        try {
          const nj = startJob({ message: RESUME_MSG, check: job.check, timeout: job.timeoutS, stallSecs: job.stallSecs }, { parent: job });
          nj.resumedFrom = job.id; nj.notes.push(`auto-resumed job ${job.id} in the same session after: ${flaky}`); persistJob(nj);
          job.status = 'moved'; job.movedTo = nj.id; job.resumed = true;
        } catch (e) { job.notes.push(`auto-resume failed to start: ${e.message || e}`); }
        return;
      }
    }
  }
  if (code !== 0 || down) {
    job.status = 'failed';
    job.error = down ? `backend unavailable: ${down}` : (job.error || `exited with code ${code}${signal ? ` (${signal})` : ''}`);
    job.unavailable = !!down || (Date.now() - job.started < 20000 && out.trim().length < 300);
    job.ended = Date.now();
    if (down) markDown(job.agent, down, String(out).split('\n').filter(l => l.length < 2000).slice(-15).join('\n'));
    tryFallback(job);
    return;
  }
  await discoverSession(job).catch(() => {});
  if (job.check) {
    job.status = 'checking';
    job.checkResult = await runCheck(job);
    if (job.status !== 'checking') return;   // stopped during the check
    if (!job.checkResult.ok) { job.status = 'check_failed'; job.ended = Date.now(); return; }
  }
  if (job.isolate) {
    job.changes = workspaceChanges(job);
    if (job.apply && job.changes.length) applyChanges(job, job.changes);
  } else job.changes = snapshotChanges(job);
  job.status = 'done'; job.ended = Date.now(); markUp(job.agent);
}

// Backend down → hand the same task to the next agent in the fallback chain (only for availability failures, never
// for a task the worker attempted and got wrong).
function fallbackChain(job) {
  const o = job.opts;
  if (o.fallback === false) return [];
  const explicit = Array.isArray(o.fallback);
  const list = explicit ? o.fallback : DEFAULT_FALLBACK;
  const tried = new Set(job.tried || [job.agent]);
  const sameDown = new Set([...tried].map(t => SAME_BACKEND[t]).filter(Boolean));
  return list.filter(x => ALL_AGENTS.includes(x) && !tried.has(x) && !sameDown.has(x) && (explicit || !downInfo(x)));
}
function tryFallback(job) {
  if (!job.unavailable || job.followUpOf) return;
  for (const next of fallbackChain(job)) {
    const bin = AGENTS[next].bin;
    if (!installed(bin)) continue;
    try {
      const nj = startJob({ ...job.opts, agent: next }, { tried: [...(job.tried || [job.agent]), next], from: job });
      job.status = 'moved'; job.movedTo = nj.id; persistJob(job);
      return;
    } catch (e) { job.notes.push(`fallback to ${next} failed to start: ${e.message || e}`); }
  }
}

function startJob(a, { tried, from, parent } = {}) {
  if (NO_ORCH) throw new Error('nested orchestration is disabled inside a delegated agent.');
  if (!parent && (!a.task || !String(a.task).trim())) throw new Error('task is required');
  const agent = parent ? parent.agent : a.agent;
  if (!ALL_AGENTS.includes(agent)) throw new Error(`unknown agent "${agent}". Options: ${ALL_AGENTS.join(', ')}`);
  const job = newJob(parent ? { ...parent.opts, ...a, cwd: parent.opts.cwd, isolate: parent.isolate, files: [] } : a, agent);
  if (parent) { job.opts = { ...parent.opts, ...a, task: parent.opts.task }; job.followUpOf = parent.id; job.session = parent.session; job.apply = parent.apply && a.apply !== false; }
  if (tried) job.tried = tried;
  if (from) { job.movedFrom = from.id; job.notes.push(`moved here from job ${from.id} [${from.agent}]: ${from.error}`); }
  try { prepJob(job, a, parent); } catch (e) { fs.rmSync(job.dir, { recursive: true, force: true }); jobSeq--; throw e; }
  if (!parent && AGENTS[agent] && AGENTS[agent].presetSession) job.session = AGENTS[agent].presetSession();
  JOBS.set(job.id, job); persistJob(job);
  const resumable = !AGENTS[agent] || AGENTS[agent].resumable !== false;
  if (parent && !resumable) job.session = null;
  const sc = (x) => { if (process.env.AGENT_BRIDGE_NO_SCRUB === '1') return String(x); const r = scrub(String(x)); if (r.hits.length) job.notes.push(`scrubbed from the task before sending: ${[...new Set(r.hits)].join(', ')}`); return r.text; };
  const task = !parent ? (job.isolate ? isolatedPreamble(job) : '') + sc(a.task)
    : resumable ? sc(a.message)
    : `[agent-bridge] This continues an earlier task in this same folder; the previous session could not be resumed. The earlier task was:\n---\n${parent.opts.task}\n---\nThe work done so far is in this folder: check the current files first and build on them, do not start over.\n\nNow: ${a.message}`;
  if (!installed(AGENTS[agent].bin)) {   // treat like a down backend so the fallback chain kicks in
    job.status = 'failed'; job.error = `"${AGENTS[agent].bin}" is not installed`; job.unavailable = true; job.ended = Date.now();
    tryFallback(job);
  } else spawnCli(job, task);
  return job;
}

// ---------- persistence: job state survives an MCP restart ----------
// Each job's state is written to <JOBS_DIR>/<pid>-<id>/job.json. After the MCP server restarts (or from another
// process) a job can still be read, continued (agent_send), applied or restored by that folder name ("key").
const PERSIST_KEYS = ['id', 'agent', 'task', 'dir', 'logPath', 'status', 'started', 'ended', 'code', 'signal', 'cwd', 'isolate',
  'check', 'checkTimeout', 'stallSecs', 'timeoutS', 'warnings', 'notes', 'opts', 'apply', 'ws', 'session', 'pid', 'error',
  'unavailable', 'tried', 'resumedFrom', 'resumed', 'movedTo', 'movedFrom', 'followUpOf', 'checkResult', 'changes', 'applied', 'snapshot', 'restored'];
const jobKey = (job) => job.dir ? path.basename(job.dir) : String(job.id);
function persistJob(job) {
  if (!job || !job.dir) return;
  try {
    const o = {}; for (const k of PERSIST_KEYS) if (job[k] !== undefined) o[k] = job[k];
    o.key = jobKey(job);
    if (o.ws) { o.ws = { ...o.ws }; delete o.ws.keepDot; }
    for (const f of ['movedTo', 'movedFrom', 'followUpOf']) { const r = o[f] != null && JOBS.get(String(o[f])); if (r && r.dir) o[f] = jobKey(r); }
    fs.writeFileSync(path.join(job.dir, 'job.json'), JSON.stringify(o));
  } catch {}
}
const pidAlive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function loadJob(key) {
  const m = /^(\d+)-(\d+)$/.exec(key); if (!m) return null;
  if (Number(m[1]) === process.pid) return JOBS.get(m[2]) || null;   // one of ours: the live object
  let o; try { o = JSON.parse(fs.readFileSync(path.join(JOBS_DIR, key, 'job.json'), 'utf8')); } catch { return null; }
  o.id = key; o.fromDisk = true;
  o.notes = o.notes || []; o.warnings = o.warnings || []; o.opts = o.opts || {}; o.task = o.task || '';
  if (o.ws) { const l = o.ws.listed || []; o.ws.keepDot = (r) => l.some(i => i === r || i.startsWith(r + '/')); }
  if (isActive(o)) {
    if (pidAlive(o.pid)) { o.status = 'orphaned'; o.error = `still running as pid ${o.pid}, but the MCP process that started it is gone, so nothing will check or copy back its output; agent_stop id=${key} or agent_apply it after it exits`; }
    else { o.status = 'lost'; o.error = 'the MCP process that ran it exited before it finished; partial output below, files (if any) are in its workspace (agent_apply)'; }
  }
  JOBS.set(key, o);
  return o;
}
function getJob(id) { if (id == null) return null; id = String(id); return JOBS.get(id) || loadJob(id); }
function diskJobs(limit = 12) {
  let names = []; try { names = fs.readdirSync(JOBS_DIR).filter(n => /^\d+-\d+$/.test(n) && !n.startsWith(process.pid + '-')); } catch { return []; }
  const rows = [];
  for (const n of names) { try { const st = fs.statSync(path.join(JOBS_DIR, n, 'job.json')); rows.push({ n, t: st.mtimeMs }); } catch {} }
  return rows.sort((a, b) => b.t - a.t).slice(0, limit).map(({ n }) => { try { const o = JSON.parse(fs.readFileSync(path.join(JOBS_DIR, n, 'job.json'), 'utf8')); o.key = n;
    if (isActive(o)) { o.status = pidAlive(o.pid) ? 'orphaned' : 'lost';
      if (o.status === 'lost') { try { const f = path.join(JOBS_DIR, n, 'job.json'); const raw = JSON.parse(fs.readFileSync(f, 'utf8')); raw.status = 'lost'; raw.ended = raw.ended || Date.now(); fs.writeFileSync(f, JSON.stringify(raw)); } catch {} } }
    return o; } catch { return null; } }).filter(Boolean);
}

// ---------- rendering ----------
const final = (job) => { let j = job; const seen = new Set(); while (j.movedTo && getJob(j.movedTo) && !seen.has(j.id)) { seen.add(j.id); j = getJob(j.movedTo); } return j; };
const head = (j) => `job ${j.id} [${j.agent}] ${j.status}${j.code != null ? ` (exit ${j.code})` : ''}${j.error ? ` — ${j.error}` : ''}`;
const list = (arr, n = 25) => arr.slice(0, n).join(', ') + (arr.length > n ? `, … (+${arr.length - n} more)` : '');

function render(job0, maxChars) {
  const j = final(job0);
  const parts = [];
  if (j !== job0) {   // show the fallback trail
    let k = job0; const trail = [];
    while (k && k !== j) { trail.push(`job ${k.id} [${k.agent}] failed — ${k.error}`); k = getJob(k.movedTo); }
    parts.push(`↪ ${job0.resumed || j.resumedFrom ? 'auto-resumed' : 'fallback'}: ${trail.join(' → ')} → moved to job ${j.id} [${j.agent}]${j.resumedFrom ? (AGENTS[j.agent] && AGENTS[j.agent].resumable === false ? ' (same workspace, task restated)' : ' (same session)') : ''}.`);
  }
  const out = jobLog(j, Math.min(Math.max(maxChars || 8000, 500), 200000));
  if (isActive(j)) {
    const idle = idleSecs(j);
    const stall = j.status === 'running' && idle > j.stallSecs ? ` NOTE: no new output for ${idle}s. Some workers think silently for minutes; if this keeps growing, agent_stop id=${j.id} rather than wait for the timeout.` : '';
    parts.push(`${head(j)} — ${j.status === 'checking' ? 'worker finished; running the check' : 'still running'} after ${Math.round((Date.now() - j.started) / 1000)}s.${stall} Call agent_result id=${j.id} to keep waiting.`);
    parts.push('--- output so far ---\n' + (out || '(nothing yet)'));
    return parts.join('\n');
  }
  const refused = ['done', 'failed', 'check_failed'].includes(j.status) && looksLikeRefusal(out);
  parts.push(head(j) + (refused ? ' ⚠ worker may have declined — see note' : ''));
  if (j.status === 'failed' && j.unavailable && !j.movedTo) parts.push(`⚠ The worker's backend looks unavailable and no fallback agent could take it${j.opts.fallback === false ? ' (fallback disabled)' : ''}. Delegate elsewhere or do it yourself.`);
  for (const n of j.notes) parts.push('note: ' + n);
  parts.push('--- output ---\n' + (out || '(no output captured)'));
  if (j.checkResult) {
    const c = j.checkResult;
    parts.push(`--- check \`${j.check}\`: ${c.ok ? 'PASSED' : `FAILED (exit ${c.code ?? c.signal ?? '?'})`} ---${c.out.trim() ? '\n' + c.out.trim() : ''}`);
    if (!c.ok) parts.push(`⚠ The worker reported it was finished, but the check failed, so this is NOT done${j.isolate ? ' and nothing was copied back' : ''}. Send the failure back with agent_send id=${j.id} (same session, no need to repeat context), or fix it yourself.`);
  }
  parts.push(...changeLines(j));
  if (refused) parts.push('⚠ This reads like a REFUSAL/FLAG, not a finished result. If the work is authorized it may be a false positive — do NOT treat it as the answer. Give the worker explicit authorization/scope and retry, delegate to a different agent, or do it yourself; and report the refusal to the user.');
  if (j.session && !j.unavailable && ['done', 'check_failed', 'failed'].includes(j.status)) parts.push(`Follow up in the same session: agent_send id=${j.id} message="…".`);
  return parts.join('\n');
}
function changeLines(j) {
  const L = [];
  if (j.isolate && j.ws) {
    const ch = j.changes || (j.status === 'check_failed' || j.status === 'failed' ? workspaceChanges(j) : []);
    const applied = (j.applied || []).map(x => x.rel);
    if (applied.length) L.push(`Copied back to ${j.cwd}: ${list(applied)}. Previous versions are saved; agent_restore id=${j.id} undoes it.`);
    const pending = ch.filter(c => !applied.includes(c.rel)).map(c => c.rel);
    if (pending.length) L.push(`Files in the workspace not copied back${!j.opts.cwd ? ' (no cwd given)' : j.apply ? '' : ' (apply:false)'}: ${list(pending)} — in ${j.ws.work}. agent_apply id=${j.id} copies them (with backups).`);
    if (!ch.length && !applied.length && j.status === 'done') L.push(`No files were created or changed (workspace ${j.ws.work}).`);
  } else if (j.snapshot && j.changes) {
    if (j.changes.length) L.push(`Changed in ${j.cwd}: ${list(j.changes.map(c => `${c.rel} (${c.kind})`))}. A snapshot from before the worker started is kept; agent_restore id=${j.id} undoes these changes.`);
    else L.push(`No files in ${j.cwd} were changed.`);
  }
  if (j.restored) L.push(`(restored: ${j.restored})`);
  return L;
}
function idleSecs(job) { try { return Math.round((Date.now() - fs.statSync(job.logPath).mtimeMs) / 1000); } catch { return Math.round((Date.now() - job.started) / 1000); } }

async function waitFor(jobs, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end && jobs.some(j => isActive(final(j)))) await nap(500);
}
function renderGroup(gid, maxChars) {
  const g = GROUPS.get(gid);
  const per = Math.max(800, Math.floor((maxChars || 16000) / g.ids.length));
  const jobs = g.ids.map(id => JOBS.get(id));
  const running = jobs.filter(j => isActive(final(j))).length;
  const parts = [`group ${gid}: "${short(g.task, 100)}" on ${jobs.map(j => j.agent).join(', ')} — ${running ? `${running} still running; call agent_result id=${gid} to keep waiting` : 'all finished'}.`];
  for (const n of g.notes) parts.push('note: ' + n);
  for (const j of jobs) parts.push(`\n===== ${j.agent} (job ${j.id}) =====\n` + render(j, per));
  if (!running) parts.push('\nCompare the answers: agreement raises confidence; where they disagree, verify the point yourself before relying on any of them. Each worker\'s files stay in its own workspace; agent_apply id=<job> copies one of them back.');
  return parts.join('\n');
}

// ---------- tool entry points ----------
export async function agentsList() {
  const rows = Object.entries(AGENTS).map(([n, s]) => { const d = downInfo(n);
    return `  ${n}: ${installed(s.bin) ? `installed (${resolveBin(s.bin)})` : 'NOT INSTALLED'}${n === 'clixad' ? ' (read-only tools)' : ''}${n === 'kilocode' ? ' (same binary + account as kilo — not an extra lane)' : ''}${d ? ` — ⚠ DOWN: "${d.why}" (skipped for ${d.mins} more min)` : ''}`; });
  return 'Agents you can delegate to (each runs on its own model and credentials):\n' + rows.join('\n') +
    `\nDefault fallback order: ${DEFAULT_FALLBACK.join(' → ')}.` + '\nagent_run(agent, task, cwd, files, check) runs one; agent_run_all runs the same task on several and compares. Review their output.';
}
export async function agentRun(a) {
  const skipped = [];
  if (a.fallback !== false && !a.noSkip) {
    const d = downInfo(a.agent);
    if (d) {
      const chain = (Array.isArray(a.fallback) ? a.fallback : DEFAULT_FALLBACK).filter(x => x !== a.agent && x !== SAME_BACKEND[a.agent] && ALL_AGENTS.includes(x) && installed(AGENTS[x].bin) && !downInfo(x));
      if (chain.length) { skipped.push(`skipped ${a.agent}: its backend reported "${d.why}" ${Math.round((Date.now() - d.since) / 60000)} min ago (rechecked in ${d.mins} min; pass noSkip:true to force it) → using ${chain[0]}`); a = { ...a, agent: chain[0], fallback: Array.isArray(a.fallback) ? a.fallback.filter(x => x !== chain[0]) : a.fallback }; }
    }
  }
  const job = startJob(a);
  for (const n of skipped) job.notes.push(n);
  const pre = [`started ${job.agent} job ${job.id} (${job.isolate ? `isolated workspace ${job.ws.work}; ${job.ws.listed.length ? `copied in: ${list(job.ws.listed, 10)}` : 'empty'}; ${job.apply ? `output copied back to ${job.cwd} when done` : 'output stays in the workspace'}` : `in ${job.cwd}, snapshot taken`}${job.check ? `; check: ${job.check}` : ''}; timeout ${job.timeoutS}s; persistent id ${jobKey(job)} — still usable after an MCP restart).`];
  for (const w of job.warnings) pre.push('⚠ ' + w);
  await waitFor([job], clamp(a.wait, 0, 50, 40) * 1000);
  return pre.join('\n') + '\n' + render(job, a.maxChars);
}
export async function agentResult(a) {
  const id = String(a.id);
  if (GROUPS.has(id)) { await waitFor(GROUPS.get(id).ids.map(i => JOBS.get(i)), clamp(a.wait, 0, 50, 40) * 1000); return renderGroup(id, a.maxChars); }
  const job = getJob(id);
  if (!job) throw new Error(`no job "${a.id}" (jobs: ${[...JOBS.keys()].join(', ') || 'none'}; groups: ${[...GROUPS.keys()].join(', ') || 'none'}).`);
  await waitFor([job], clamp(a.wait, 0, 50, 40) * 1000);
  return render(job, a.maxChars);
}
export async function agentSend(a) {
  const parent0 = getJob(a.id);
  if (!parent0) throw new Error(`no job "${a.id}".`);
  const parent = final(parent0);
  if (isActive(parent) || parent.status === 'orphaned') throw new Error(`job ${parent.id} is still ${parent.status}; wait for it (agent_result) or agent_stop it first.`);
  if (!a.message || !String(a.message).trim()) throw new Error('message is required');
  const resumable = AGENTS[parent.agent] && AGENTS[parent.agent].resumable !== false;
  if (resumable && !parent.session) { await discoverSession(parent).catch(() => {}); if (parent.session) persistJob(parent); }   // failed jobs never ran the lookup
  if (resumable && !parent.session) throw new Error(`no session id was recorded for job ${parent.id} [${parent.agent}], so it cannot be continued. Start a new agent_run with the full context.`);
  const job = startJob({ ...a, check: a.check !== undefined ? a.check : parent.check }, { parent });
  const pre = `sent follow-up to ${job.agent} ${!resumable ? 'as a fresh run in the same workspace with the earlier task restated (its sessions cannot be resumed headlessly)' : `session ${parent.session === 'last-in-folder' ? '(last in folder)' : parent.session}`} as job ${job.id}${job.check ? ` (check: ${job.check})` : ''}.`;
  await waitFor([job], clamp(a.wait, 0, 50, 40) * 1000);
  return pre + '\n' + render(job, a.maxChars);
}
export async function agentRunAll(a) {
  if (NO_ORCH) throw new Error('nested orchestration is disabled inside a delegated agent.');
  const gid = 'g' + (++groupSeq); const g = { task: String(a.task || ''), ids: [], notes: [] };
  let want;
  if (Array.isArray(a.agents) && a.agents.length) want = a.agents;
  else {
    want = Object.keys(AGENTS).filter(n => installed(AGENTS[n].bin) && n !== 'kilocode');   // kilocode = kilo's binary
    for (const n of want.filter(x => downInfo(x))) g.notes.push(`${n}: skipped — backend down (${downInfo(n).why}); rechecked in ${downInfo(n).mins} min`);
    want = want.filter(x => !downInfo(x));
  }
  for (const agent of want) {
    try { const j = startJob({ ...a, agent, isolate: true, apply: false, fallback: false }); g.ids.push(j.id); }
    catch (e) { g.notes.push(`${agent}: not started — ${e.message || e}`); }
  }
  if (!g.ids.length) throw new Error('no agent could be started: ' + g.notes.join('; '));
  GROUPS.set(gid, g);
  await waitFor(g.ids.map(i => JOBS.get(i)), clamp(a.wait, 0, 50, 45) * 1000);
  return renderGroup(gid, a.maxChars);
}
export function agentApply(a) {
  const job = final(getJob(a.id) || {});
  if (!job.id) throw new Error(`no job "${a.id}".`);
  if (!job.isolate) throw new Error(`job ${job.id} ran in place (isolate:false); its changes are already in ${job.cwd}.`);
  if (isActive(job)) throw new Error(`job ${job.id} is still ${job.status}.`);
  if (!job.opts.cwd && !a.cwd) throw new Error('this job had no cwd; pass cwd to say where to copy its files.');
  if (a.cwd) job.cwd = expand(a.cwd);
  const changes = workspaceChanges(job).filter(c => !a.files || [].concat(a.files).includes(c.rel));
  if (!changes.length) return `job ${job.id}: nothing new to copy back.`;
  const applied = applyChanges(job, changes);
  return `job ${job.id} [${job.agent}, ${job.status}]: copied ${list(applied.map(x => x.rel))} to ${job.cwd}. Overwritten files were backed up; agent_restore id=${job.id} undoes it.` +
    (job.status !== 'done' ? `\n⚠ this job's status is ${job.status} — make sure the output is what you want.` : '');
}
export function agentRestore(a) {
  const job = final(getJob(a.id) || {});
  if (!job.id) throw new Error(`no job "${a.id}".`);
  if (isActive(job)) throw new Error(`job ${job.id} is still ${job.status}; agent_stop it first.`);
  const restored = [], removed = [], skipped = [];
  const removedDir = path.join(job.dir, 'removed');
  const here = (rel) => path.join(job.cwd, rel);
  const cur = (rel) => fs.existsSync(here(rel)) ? sig(here(rel)) : null;
  if (job.isolate) {
    for (const x of (job.applied || []).slice().reverse()) {
      if (cur(x.rel) !== x.post) { skipped.push(`${x.rel} (changed again since)`); continue; }
      if (x.existed) { copyFile(path.join(job.dir, 'backup', x.rel), here(x.rel)); restored.push(x.rel); }
      else { moveFile(here(x.rel), path.join(removedDir, x.rel)); removed.push(x.rel); }
      delete job.ws.base[x.rel];   // no longer synced: agent_apply can copy it again
    }
    job.applied = [];
  } else if (job.snapshot) {
    const changes = job.changes || snapshotChanges(job);
    for (const c of changes) {
      if (c.post !== undefined && cur(c.rel) !== c.post) { skipped.push(`${c.rel} (changed again since)`); continue; }
      if (c.kind === 'added') { moveFile(here(c.rel), path.join(removedDir, c.rel)); removed.push(c.rel); }
      else if (c.backed) { copyFile(path.join(job.snapshot.dir, c.rel), here(c.rel)); restored.push(c.rel); }
      else skipped.push(`${c.rel} (no backup: too large)`);
    }
    job.changes = [];
  } else return `job ${job.id}: nothing to restore.`;
  job.restored = `${restored.length} restored, ${removed.length} new file(s) moved out`; persistJob(job);
  return `job ${job.id}: restored ${restored.length ? list(restored) : 'none'}` +
    (removed.length ? `; files the worker created were moved to ${removedDir}: ${list(removed)}` : '') +
    (skipped.length ? `; left alone: ${list(skipped)}` : '') + '.';
}
export function agentStop(a) {
  const ids = a.id != null ? [String(a.id)] : [...JOBS.keys()];
  const stopped = [];
  for (const id of ids) {
    if (GROUPS.has(id)) { for (const m of GROUPS.get(id).ids) ids.push(m); continue; }
    const j0 = getJob(id); if (!j0) continue;
    const j = final(j0); if (!isActive(j) && j.status !== 'orphaned') continue;
    killJob(j); if (j.timer) clearTimeout(j.timer);
    j.status = 'stopped'; j.ended = Date.now(); stopped.push(j.id); persistJob(j);
  }
  return `stopped job(s): ${stopped.join(', ') || 'none running'}`;
}
export function agentJobs() {
  const older = diskJobs().filter(o => !JOBS.has(o.key)).map(o => `${o.key}: ${o.agent} — ${o.status}${o.code != null ? ` (exit ${o.code})` : ''} — "${short(o.task, 70)}"`);
  const olderTxt = older.length ? `\nEarlier jobs (from before an MCP restart or another client; use the key as id for agent_result / agent_send / agent_apply / agent_restore):\n${older.join('\n')}` : '';
  if (!JOBS.size) return 'no agent jobs yet in this process (use agent_run).' + olderTxt;
  const rows = [...JOBS.values()].map(j => `${j.id}: ${j.agent} — ${j.status}${j.code != null ? ` (exit ${j.code})` : ''}${j.movedTo ? ` → job ${j.movedTo}` : ''}${j.followUpOf ? ` (follow-up of ${j.followUpOf})` : ''} — "${short(j.task, 70)}"`);
  for (const [gid, g] of GROUPS) rows.push(`${gid}: group of jobs ${g.ids.join(', ')} — "${short(g.task, 70)}"`);
  return rows.join('\n') + olderTxt;
}

export const ORCH_TOOLS = { agents_list: agentsList, agent_run: agentRun, agent_result: agentResult, agent_send: agentSend, agent_run_all: agentRunAll, agent_apply: agentApply, agent_restore: agentRestore, agent_stop: agentStop, agent_jobs: agentJobs };
// test hook: reset state between test cases
export function _reset() { JOBS.clear(); GROUPS.clear(); }
export const isSensitivePath = (p) => String(p).split(path.sep).some(x => SENSITIVE_RE.test(x)) || /\/\.(ssh|gnupg|aws|azure|kube|docker|mozilla|password-store)\//.test(p);
export const _api = { jobKey, startJob, final, isActive, getJob, render: (j, m) => render(j, m) };
