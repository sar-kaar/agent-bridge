// Runs commands written by external models. Bubblewrap: only the job's own folder is writable, the home folder and the
// rest of the disk do not exist inside, the environment is empty and there is no network. A job that asks for the web gets
// a filtering proxy to public sites only (lib/webproxy.mjs), never the host's own network.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { startProxy, BRIDGE } from './webproxy.mjs';
const has = (b) => { try { execFileSync('which', [b], { stdio: 'ignore' }); return true; } catch { return false; } };
let ok = null;
export const sandboxReady = () => (ok ??= has('bwrap'));
let scope = null;
const limits = () => {   // memory / process caps, so a runaway program cannot take the computer down
  if (scope === null) { scope = []; const pre = ['systemd-run', '--user', '--scope', '-q', '--collect', '-p', 'MemoryMax=2G', '-p', 'MemorySwapMax=0', '-p', 'TasksMax=256'];
    try { execFileSync(pre[0], [...pre.slice(1), 'true'], { stdio: 'ignore', timeout: 5000 }); scope = pre; } catch {} }
  return scope;
};
export function sandboxArgs(dir, { network = false } = {}) {
  const a = ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv', '--ro-bind', '/usr', '/usr'];
  for (const d of ['bin', 'sbin', 'lib', 'lib64']) a.push('--symlink', `usr/${d}`, `/${d}`);
  for (const f of ['alternatives', 'ld.so.cache', 'ld.so.conf', 'ld.so.conf.d', 'passwd', 'group', 'nsswitch.conf', 'ssl', 'ca-certificates', 'localtime', 'python3', 'java-21-openjdk'])
    a.push('--ro-bind-try', `/etc/${f}`, `/etc/${f}`);
  if (network) a.push('--ro-bind', network, '/proxy');
  a.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--bind', dir, '/work', '--chdir', '/work');
  const px = network ? Object.fromEntries(['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY'].map(k => [k, 'http://127.0.0.1:3128'])) : {};
  if (network) px.NODE_USE_ENV_PROXY = '1';
  for (const [k, v] of Object.entries({ ...px, PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp', LANG: 'C.UTF-8', TERM: 'dumb', CI: '1', PYTHONDONTWRITEBYTECODE: '1', PIP_BREAK_SYSTEM_PACKAGES: '1' })) a.push('--setenv', k, v);
  return a;
}
export async function runSandboxed(dir, cmd, { network = false, timeoutS = 120, maxOut = 6000 } = {}) {
  if (!sandboxReady()) return { ok: false, code: null, out: 'bubblewrap (bwrap) is not installed, so commands from external models are not run' };
  let pdir = null, stop = null;
  if (network) { pdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-px-')); stop = await startProxy(path.join(pdir, 's')); }
  try { return await exec(dir, network ? `exec 3< <(exec node -e "$AB_BRIDGE" 2>/dev/null); read -r _ <&3; unset AB_BRIDGE\n${cmd}` : cmd, { network: pdir, timeoutS, maxOut }); }
  finally { stop?.(); if (pdir) fs.rmSync(pdir, { recursive: true, force: true }); }
}
function exec(dir, cmd, { network, timeoutS, maxOut }) {
  return new Promise((resolve) => {
    const argv = [...limits(), 'bwrap', ...sandboxArgs(dir, { network }), ...(network ? ['--setenv', 'AB_BRIDGE', BRIDGE] : []), 'bash', '-c', cmd];
    const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = '', timedOut = false; const add = (d) => { out += d; if (out.length > 200000) out = out.slice(0, 5000) + '\n…\n' + out.slice(-100000); };
    child.stdout.on('data', add); child.stderr.on('data', add);
    const t = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, timeoutS * 1000);
    child.on('error', (e) => { clearTimeout(t); resolve({ ok: false, code: null, out: String(e.message) }); });
    child.on('close', (code) => { clearTimeout(t); if (out.length > maxOut) out = out.slice(0, maxOut / 3) + '\n…[output trimmed]…\n' + out.slice(-maxOut * 2 / 3);
      resolve({ ok: code === 0, code, out: out + (timedOut ? `\n[killed after ${timeoutS}s]` : '') }); });
  });
}
