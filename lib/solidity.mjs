// Solidity audit tools: deterministic, local, free analysers that agents can run like any other bridge tool.
//   slither  — static analysis (~90 detectors), works on Hardhat / Foundry / plain .sol
//   echidna  — property / assertion fuzzer for a harness contract you write
//   mutate   — slither-mutate: plants bugs one at a time and reports the ones the tests did NOT catch
//   semgrep  — pattern rules (default: Decurity smart-contract rules in ~/.cache/semgrep-rules), metrics off
// Runs are background jobs (they can take minutes to hours): sol_run starts one, sol_result reads it.
// No shell: every argument is passed as an array element. Job state lives on disk, so it survives an MCP restart.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const HOME = os.homedir();
const ROOT = path.join(HOME, '.cache/agent-bridge/sol-jobs');
const LIVE = new Map();   // id -> child process, for sol_stop
const STOPPED = new Set(); // ids stopped by sol_stop while this process owns them

function which(bin) {
  for (const d of [path.join(HOME, '.local/bin'), ...(process.env.PATH || '').split(':')]) {
    const p = path.join(d, bin);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* next */ }
  }
  return null;
}

const strList = (v, what) => {
  if (v == null) return [];
  if (!Array.isArray(v) || v.some(x => typeof x !== 'string')) throw new Error(`${what} must be an array of strings`);
  return v;
};

const RECIPES = {
  slither: (a, out) => ({
    bin: 'slither',
    args: [a.target || '.', '--filter-paths', a.filterPaths || 'node_modules|test|scripts|lib/forge-std',
      ...(a.includeInformational ? [] : ['--exclude-informational', '--exclude-optimization']),
      '--json', path.join(out, 'slither.json'), ...strList(a.extraArgs, 'extraArgs')],
  }),
  echidna: (a, out) => {
    if (!a.contract) throw new Error('echidna needs contract: the name of your test harness contract (its echidna_* functions return bool, or use testMode "assertion")');
    return {
      bin: 'echidna',
      args: [a.target || '.', '--contract', String(a.contract), '--format', 'text',
        '--test-limit', String(a.testLimit || 50000), '--corpus-dir', path.join(out, 'corpus'),
        ...(a.config ? ['--config', String(a.config)] : []), ...(a.testMode ? ['--test-mode', String(a.testMode)] : []),
        ...strList(a.extraArgs, 'extraArgs')],
    };
  },
  mutate: (a, out) => {
    if (!a.target) throw new Error('mutate needs target: the .sol file or folder to mutate, e.g. src/active/bridge/ZipperEndpoint.sol');
    return {
      bin: 'slither-mutate',
      args: [String(a.target), '--test-cmd', String(a.testCmd || 'npx hardhat test'), '--timeout', String(a.perMutantTimeout || 180),
        '--output-dir', path.join(out, 'mutants'), '-v', ...strList(a.extraArgs, 'extraArgs')],
    };
  },
  semgrep: (a, out) => ({
    bin: 'semgrep',
    args: ['scan', '--metrics=off', '--disable-version-check', '--config',
      String(a.config || path.join(HOME, '.cache/semgrep-rules/smart-contracts/solidity')),
      '--json', '-o', path.join(out, 'semgrep.json'), ...strList(a.extraArgs, 'extraArgs'), String(a.target || '.')],
  }),
};

const metaPath = id => path.join(ROOT, id, 'job.json');
const readMeta = id => { try { return JSON.parse(fs.readFileSync(metaPath(id), 'utf8')); } catch { return null; } };
const writeMeta = (id, m) => fs.writeFileSync(metaPath(id), JSON.stringify(m, null, 1));

export function solRun(a = {}) {
  const tool = String(a.tool || '');
  if (!RECIPES[tool]) return `tools: ${Object.keys(RECIPES).join(', ')}. Pass tool and cwd (the project folder).`;
  const cwd = path.resolve(String(a.cwd || '').replace(/^~(?=\/|$)/, HOME));
  if (!a.cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`cwd is not a folder: ${a.cwd}`);
  if (cwd === HOME || cwd === '/') throw new Error('refusing to run in the home folder or /; pass the project folder');
  const id = `${tool}-${Date.now().toString(36)}`;
  const out = path.join(ROOT, id);
  fs.mkdirSync(out, { recursive: true });
  const { bin, args } = RECIPES[tool](a, out);
  const exe = which(bin);
  if (!exe) throw new Error(`${bin} is not installed (expected in ~/.local/bin or PATH)`);
  const log = fs.openSync(path.join(out, 'output.log'), 'a');
  const env = { ...process.env, PATH: `${path.join(HOME, '.local/bin')}:${process.env.PATH || ''}` };
  const child = spawn(exe, args, { cwd, env, stdio: ['ignore', log, log], detached: true });
  const timeoutSec = Math.min(Number(a.timeoutSec) || 3600, 6 * 3600);
  const meta = { id, tool, cwd, cmd: [bin, ...args], pid: child.pid, status: 'running', started: new Date().toISOString(), timeoutSec };
  writeMeta(id, meta);
  LIVE.set(id, child);
  const killer = setTimeout(() => { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } meta.timedOut = true; }, timeoutSec * 1000);
  child.on('exit', (code, sig) => {
    clearTimeout(killer); LIVE.delete(id); fs.closeSync(log);
    Object.assign(meta, { status: meta.timedOut ? 'timeout' : STOPPED.has(id) ? 'stopped' : 'done', exitCode: code, signal: sig, ended: new Date().toISOString() });
    writeMeta(id, meta);
  });
  child.unref();
  const warn = tool === 'mutate' ? '\nNOTE: slither-mutate edits the target files in place while it runs and restores them after. Do not run tests or other tools in this folder until it is done; prefer a throwaway copy of the project.' : '';
  return `started ${tool} job ${id} in ${cwd}\ncommand: ${meta.cmd.join(' ')}\noutput: ${out}\nRead it with sol_result id=${id}.${warn}`;
}

function slitherSummary(out) {
  let d; try { d = JSON.parse(fs.readFileSync(path.join(out, 'slither.json'), 'utf8')); } catch { return ''; }
  const rs = d?.results?.detectors || [];
  const order = { High: 0, Medium: 1, Low: 2, Informational: 3, Optimization: 4 };
  rs.sort((x, y) => (order[x.impact] ?? 9) - (order[y.impact] ?? 9));
  const lines = rs.map(x => `[${x.impact}/${x.confidence}] ${x.check}: ${String(x.description).split('\n')[0].slice(0, 240)}`);
  return `\n--- ${rs.length} slither findings (each is a LEAD, not a bug: verify by reading the code) ---\n${lines.join('\n')}`;
}

function semgrepSummary(out, all) {
  let d; try { d = JSON.parse(fs.readFileSync(path.join(out, 'semgrep.json'), 'utf8')); } catch { return ''; }
  const rs = d.results || [];
  const order = { ERROR: 0, WARNING: 1, INFO: 2 };
  const shown = rs.filter(r => all || r.extra?.severity !== 'INFO').sort((x, y) => (order[x.extra?.severity] ?? 9) - (order[y.extra?.severity] ?? 9));
  const lines = shown.map(r => `[${r.extra?.severity}] ${r.check_id.split('.').pop()} ${r.path}:${r.start?.line} — ${String(r.extra?.message || '').split('\n')[0].slice(0, 200)}`);
  return `\n--- semgrep: ${rs.length} results, ${(d.errors || []).length} errors; showing ${shown.length}${all ? '' : ' (INFO/gas tips hidden; pass all:true)'}. Each is a LEAD to verify ---\n${lines.join('\n')}`;
}

export function solResult(a = {}) {
  if (!a.id) {
    let ids = []; try { ids = fs.readdirSync(ROOT); } catch { /* none */ }
    const rows = ids.map(readMeta).filter(Boolean).sort((x, y) => x.started < y.started ? 1 : -1).slice(0, 20)
      .map(m => `${m.id}: ${m.status}${m.exitCode != null ? ` (exit ${m.exitCode})` : ''} — ${m.cwd}`);
    return rows.length ? rows.join('\n') : 'no solidity jobs yet';
  }
  const id = String(a.id).replace(/[^\w.-]/g, '');
  const m = readMeta(id); if (!m) throw new Error(`no job ${id}`);
  const out = path.join(ROOT, id);
  let log = ''; try { log = fs.readFileSync(path.join(out, 'output.log'), 'utf8'); } catch { /* empty */ }
  const n = Math.max(5, Math.min(Number(a.lines) || 60, 400));
  const tail = log.split('\n').slice(-n).join('\n');
  const extra = m.status === 'running' ? '' : m.tool === 'slither' ? slitherSummary(out) : m.tool === 'semgrep' ? semgrepSummary(out, a.all === true) : '';
  // slither exits 255 when it reports findings; that is a normal finish, not a failure
  const note = m.tool === 'slither' && m.exitCode === 255 ? ' (255 = findings reported, normal)'
    : m.tool === 'echidna' && m.exitCode === 1 ? ' (1 = a property FAILED: see "Call sequence" below; verify it is a real bug, not a harness mistake)' : '';
  return `job ${id} [${m.tool}] ${m.status}${m.exitCode != null ? ` exit ${m.exitCode}${note}` : ''}\ncwd: ${m.cwd}\noutput dir: ${out}\n--- last ${n} log lines ---\n${tail}${extra}`;
}

export function solStop(a = {}) {
  const id = String(a.id || '').replace(/[^\w.-]/g, '');
  const m = readMeta(id); if (!m) throw new Error(`no job ${id}`);
  if (m.status !== 'running') return `job ${id} is already ${m.status}`;
  const child = LIVE.get(id);
  try { process.kill(-(child?.pid || m.pid), 'SIGTERM'); } catch { /* gone */ }
  STOPPED.add(id); if (!child) { m.status = 'stopped'; writeMeta(id, m); }
  return `stop sent to job ${id}`;
}

export const SOL_TOOLS = { sol_run: solRun, sol_result: solResult, sol_stop: solStop };
