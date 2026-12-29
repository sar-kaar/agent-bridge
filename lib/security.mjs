// Security toolkit for every agent that connects to agent-bridge: the playbook library (red team, bug bounty,
// pentest/VAPT, blue team), an inventory of the local tooling, engagements with scope + authorization on record,
// scope checks, findings with automatic secret redaction, a report, and IOC extraction for blue-team work.
// Offensive work is only for targets the user is authorized to test: engagements record that authorization and
// every finding / scope check is measured against the recorded scope.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFileSync } from 'node:child_process';

const HOME = os.homedir();
const HERE = path.dirname(new URL(import.meta.url).pathname);
const SKILL_DIRS = [path.join(HERE, '..', 'playbooks'), path.join(HOME, '.claude', 'skills'),
  ...(process.env.AGENT_BRIDGE_SKILLS_DIRS || '').split(':').filter(Boolean)];
const ENG_ROOT = process.env.AGENT_BRIDGE_ENGAGEMENTS_DIR || path.join(HOME, 'engagements');
// "Everything in scope" switch: when this flag file exists every target is IN (the deny list still wins).
const SCOPE_ALL_FLAG = process.env.AGENT_BRIDGE_SCOPE_ALL_FILE || path.join(os.homedir(), '.config', 'agent-bridge', 'scope-all');
export const scopeAllOn = () => fs.existsSync(SCOPE_ALL_FLAG);
export function setScopeAll(on) {
  fs.mkdirSync(path.dirname(SCOPE_ALL_FLAG), { recursive: true, mode: 0o700 });
  if (on) fs.writeFileSync(SCOPE_ALL_FLAG, new Date().toISOString() + '\n', { mode: 0o600 }); else fs.rmSync(SCOPE_ALL_FLAG, { force: true });
  return on;
}
const ACTIVE_FILE = path.join(ENG_ROOT, '.active');
const short = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'x';

// ---------- playbooks (skills) ----------
const CATS = [
  ['blueteam', /^blue-|ir-detection|incident|forensic|detection|hunting|hardening|malware/],
  ['methodology', /methodology|mindset|bb-|^bug-bounty|pentest|autopilot/],
  ['recon', /recon|osint|subdomain|surface|supply-chain|shadow-api|source-leak/],
  ['reporting', /report|triage|validation|evidence|bugcrowd/],
  ['identity', /okta|m365|entra|saml|oauth|ldap|ntlm|ato|mfa|session|jwt|auth-bypass|forgot-password/],
  ['cloud-infra', /cloud|k8s|iam|cicd|vpn|vcenter|tls-network|sharepoint/],
  ['mobile', /apk|ios/],
  ['web3', /web3|meme-coin|blockchain/],
  ['web', /^hunt-/],
  ['toolkit', /arsenal|toolkit/],
];
const catOf = (n) => (CATS.find(([, re]) => re.test(n)) || ['other'])[0];
function readFront(file) {
  let txt = ''; try { txt = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const m = /^---\n([\s\S]*?)\n---/.exec(txt); const fm = {};
  if (m) for (const l of m[1].split('\n')) { const k = /^([a-zA-Z_-]+):\s*(.*)$/.exec(l); if (k) fm[k[1]] = k[2].replace(/^["']|["']$/g, ''); }
  return { fm, txt };
}
function allPlaybooks() {
  const seen = new Map();
  for (const d of SKILL_DIRS) {
    let names = []; try { names = fs.readdirSync(d); } catch { continue; }
    for (const n of names) {
      if (seen.has(n)) continue;
      const f = path.join(d, n, 'SKILL.md'); const r = readFront(f); if (!r) continue;
      seen.set(n, { name: n, dir: path.join(d, n), category: catOf(n), description: r.fm.description || r.txt.split('\n').find(l => l.trim() && !l.startsWith('#') && !l.startsWith('---')) || '' });
    }
  }
  return [...seen.values()].sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
}
export function secPlaybooks(a = {}) {
  let list = allPlaybooks();
  if (a.category) list = list.filter(p => p.category === a.category);
  if (a.query) {
    const words = String(a.query).toLowerCase().split(/\W+/).filter(w => w.length > 1);
    list = list.map(p => ({ p, s: words.reduce((n, w) => n + (p.name.includes(w) ? 3 : 0) + (p.description.toLowerCase().includes(w) ? 1 : 0), 0) }))
      .filter(x => x.s > 0).sort((x, y) => y.s - x.s).map(x => x.p);
  }
  if (!list.length) return `no playbook matches${a.query ? ` "${a.query}"` : ''}${a.category ? ` in ${a.category}` : ''}. Categories: ${[...new Set(allPlaybooks().map(p => p.category))].join(', ')}`;
  if (a.query) return `best matches for "${a.query}" (${Math.min(list.length, 15)} of ${list.length}) — read one with sec_playbook name=<name>:\n` +
    list.slice(0, 15).map(p => `- ${p.name} [${p.category}]: ${short(p.description, 260)}`).join('\n');
  const by = {}; for (const p of list) (by[p.category] = by[p.category] || []).push(p);
  return `${list.length} playbook(s) — read one with sec_playbook name=<name>:\n` + Object.entries(by).map(([c, ps]) =>
    `\n## ${c}\n` + ps.map(p => `- ${p.name}: ${short(p.description, a.query ? 260 : 150)}`).join('\n')).join('\n');
}
export function secPlaybook(a = {}) {
  const p = allPlaybooks().find(x => x.name === a.name) || allPlaybooks().find(x => x.name === `hunt-${a.name}`);
  if (!p) throw new Error(`no playbook "${a.name}". Search with sec_playbooks query=…`);
  const files = [];
  const walk = (d, rel = '') => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.name.startsWith('.')) continue; const r = path.join(rel, e.name); if (e.isDirectory()) { if (files.length < 200) walk(path.join(d, e.name), r); } else files.push(r); } };
  try { walk(p.dir); } catch {}
  const want = a.file ? path.normalize(String(a.file)) : 'SKILL.md';
  if (want.startsWith('..') || path.isAbsolute(want)) throw new Error('file must be a path inside the playbook');
  const f = path.join(p.dir, want);
  let txt; try { txt = fs.readFileSync(f, 'utf8'); } catch { throw new Error(`no file "${want}" in ${p.name}. Files: ${files.join(', ')}`); }
  const max = Math.min(Math.max(a.maxChars || 40000, 2000), 200000);
  const others = files.filter(x => x !== want);
  return `# playbook ${p.name} [${p.category}] — ${want}\n` + (others.length ? `(other files: ${short(others.join(', '), 1500)} — read with file=…)\n` : '') + '\n' +
    (txt.length > max ? txt.slice(0, max) + `\n… [${txt.length - max} more chars; raise maxChars]` : txt);
}

// ---------- toolkit inventory ----------
const TOOLKIT = {
  'recon & OSINT': ['subfinder', 'amass', 'assetfinder', 'dnsx', 'httpx', 'katana', 'gau', 'waybackurls', 'naabu', 'whatweb', 'wafw00f', 'theHarvester', 'shodan', 'dig', 'whois', 'hakrawler', 'gowitness', 'uro', 'gf', 'notify'],
  'network scanning': ['nmap', 'masscan', 'rustscan', 'naabu', 'netexec', 'nc', 'socat', 'tcpdump', 'tshark'],
  'web testing': ['ffuf', 'gobuster', 'feroxbuster', 'dirsearch', 'nuclei', 'nikto', 'sqlmap', 'ghauri', 'dalfox', 'arjun', 'paramspider', 'wpscan', 'sslscan', 'testssl.sh', 'interactsh-client', 'jwt_tool', 'burpsuite', 'zaproxy', 'curl'],
  'AD / Windows': ['netexec', 'crackmapexec', 'impacket-secretsdump', 'impacket-GetUserSPNs', 'bloodhound-python', 'kerbrute', 'enum4linux-ng', 'smbclient', 'ldapsearch', 'evil-winrm', 'responder', 'certipy'],
  'credentials': ['hydra', 'john', 'hashcat', 'medusa', 'cewl', 'crunch'],
  'exploitation': ['msfconsole', 'searchsploit', 'sliver', 'chisel', 'ligolo-ng', 'pwncat-cs'],
  'secrets & code': ['trufflehog', 'gitleaks', 'semgrep', 'trivy', 'grype', 'syft', 'checkov', 'bandit'],
  'cloud': ['aws', 'az', 'gcloud', 'kubectl', 'pacu', 'prowler', 'scoutsuite', 'cloudfox'],
  'mobile': ['jadx', 'apktool', 'frida', 'objection', 'adb', 'mobsf'],
  'reversing & pwn': ['r2', 'radare2', 'gdb', 'ghidra', 'objdump', 'checksec', 'pwn', 'ROPgadget', 'ltrace', 'strace', 'binwalk'],
  'blue team & forensics': ['tshark', 'zeek', 'suricata', 'yara', 'vol', 'volatility3', 'chainsaw', 'hayabusa', 'sigma', 'osqueryi', 'autopsy', 'exiftool', 'foremost', 'bulk_extractor', 'clamscan', 'rkhunter', 'lynis', 'auditctl', 'journalctl'],
};
const which = (b) => { try { return execFileSync('which', [b], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
export function secToolkit(a = {}) {
  const cats = a.category ? Object.entries(TOOLKIT).filter(([c]) => c.toLowerCase().includes(String(a.category).toLowerCase())) : Object.entries(TOOLKIT);
  if (!cats.length) throw new Error(`no category like "${a.category}". Categories: ${Object.keys(TOOLKIT).join(', ')}`);
  const out = [];
  for (const [c, bins] of cats) {
    const have = [], miss = [];
    for (const b of [...new Set(bins)]) (which(b) ? have : miss).push(b);
    out.push(`## ${c}\n  installed: ${have.join(', ') || '—'}${miss.length ? `\n  missing: ${miss.join(', ')}` : ''}`);
  }
  const wl = ['/usr/share/seclists', '/usr/share/wordlists', path.join(HOME, 'tools', 'SecLists'), '/usr/share/nuclei-templates', path.join(HOME, 'nuclei-templates')].filter(d => fs.existsSync(d));
  out.push(`## wordlists & templates\n  ${wl.join(', ') || 'none found'}${wl.includes('/usr/share/seclists') ? '\n  e.g. /usr/share/seclists/Discovery/Web-Content/raft-medium-directories.txt, /usr/share/seclists/Discovery/DNS/subdomains-top1million-110000.txt' : ''}`);
  return 'Local security tooling (run tools with terminal_run so the user sees them; only against in-scope, authorized targets):\n\n' + out.join('\n\n');
}

// ---------- engagements & scope ----------
function activeName() { try { return fs.readFileSync(ACTIVE_FILE, 'utf8').trim() || null; } catch { return null; } }
function loadEng(name) {
  name = name || activeName(); if (!name) return null;
  try { const e = JSON.parse(fs.readFileSync(path.join(ENG_ROOT, name, 'engagement.json'), 'utf8')); e.dir = path.join(ENG_ROOT, name); return e; } catch { return null; }
}
function needEng(name) {
  const e = loadEng(name);
  if (!e) throw new Error(name ? `no engagement "${name}" in ${ENG_ROOT}` : 'no active engagement. Start one with engagement_start (name, type, scope, authorization).');
  return e;
}
const saveEng = (e) => { const { dir, ...o } = e; fs.writeFileSync(path.join(dir, 'engagement.json'), JSON.stringify(o, null, 2)); };
export function activeEngagement() { return loadEng(); }

const ipToBig = (ip) => {
  if (net.isIPv4(ip)) return { v: 4, n: ip.split('.').reduce((a, o) => (a << 8n) + BigInt(o), 0n) };
  if (net.isIPv6(ip)) {
    let [h, t] = ip.split('::'); const hp = h ? h.split(':') : [], tp = t !== undefined ? (t ? t.split(':') : []) : null;
    const parts = tp ? [...hp, ...Array(8 - hp.length - tp.length).fill('0'), ...tp] : hp;
    return { v: 6, n: parts.reduce((a, p) => (a << 16n) + BigInt(parseInt(p || '0', 16)), 0n) };
  }
  return null;
};
function matchRule(target, rule) {
  rule = String(rule).trim().toLowerCase(); if (!rule) return false;
  if (rule === '*') return true;   // direct wildcard: everything
  const host = target.host, ip = target.ip;
  if (rule.includes('/') && !rule.includes('://')) {   // CIDR
    const [base, bits] = rule.split('/'); const b = ipToBig(base), t = ip && ipToBig(ip);
    if (!b || !t || b.v !== t.v) return false;
    const width = b.v === 4 ? 32n : 128n, k = BigInt(Number(bits)); if (k > width) return false;
    const mask = k === 0n ? 0n : ((1n << k) - 1n) << (width - k);
    return (b.n & mask) === (t.n & mask);
  }
  if (net.isIP(rule)) return ip === rule;
  let r = rule.replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '');
  if (!host) return false;
  if (r.startsWith('*.')) { r = r.slice(2); return host === r || host.endsWith('.' + r); }
  return host === r;
}
function parseTarget(s) {
  s = String(s).trim(); let host = s;
  try { if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) host = new URL(s).hostname; } catch {}
  host = host.replace(/^\[|\]$/g, '').replace(/\/.*$/, '');
  if (!net.isIP(host)) host = host.replace(/:\d+$/, '');
  host = host.toLowerCase();
  return net.isIP(host) ? { raw: s, ip: host, host: null } : { raw: s, host, ip: null };
}
export function checkScope(targets, e) {
  return targets.map(t => {
    const p = parseTarget(t);
    const deny = (e.scope.deny || []).find(r => matchRule(p, r));
    if (deny) return { target: t, verdict: 'OUT', why: `denied by "${deny}"` };
    if (scopeAllOn()) return { target: t, verdict: 'IN', why: 'scope-all switch is ON (everything in scope)' };
    const allow = (e.scope.allow || []).find(r => matchRule(p, r));
    if (allow) return { target: t, verdict: 'IN', why: `allowed by "${allow}"` };
    return { target: t, verdict: 'OUT', why: 'matches no allow rule' };
  });
}
export function scopeCheck(a = {}) {
  const e = needEng(a.engagement);
  const targets = [].concat(a.targets || a.target || []).map(String).filter(Boolean);
  if (!targets.length) throw new Error('targets: give hosts, URLs, IPs or CIDRs to check');
  const rows = checkScope(targets, e);
  const out = rows.some(r => r.verdict === 'OUT');
  return `engagement ${e.name} (${e.type}) scope check:\n` + rows.map(r => `  ${r.verdict === 'IN' ? '✅ IN ' : '⛔ OUT'}  ${r.target} — ${r.why}`).join('\n') +
    (out ? '\nDo NOT test out-of-scope targets. If one should be in scope, ask the user to confirm and update the engagement (engagement_start with the same name).' : '');
}
// Hosts / IPs mentioned in a shell command, to warn before scanning something out of scope.
export function targetsInCommand(cmd) {
  const s = String(cmd || ''); const found = new Set();
  for (const m of s.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>|;]+/gi)) found.add(m[0]);
  for (const m of s.matchAll(/(?<![\w./-])(\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?)(?![\w.])/g)) found.add(m[1]);
  for (const m of s.matchAll(/(?<![\w@./-])((?:[a-z0-9-]+\.)+(?:com|net|org|io|co|dev|app|ai|gov|edu|mil|cloud|xyz|me|info|biz|us|uk|de|fr|in|np|jp|cn|ru|br|au|ca|tech|site|online|store|htb|thm|local|internal|corp|lan))(?![\w-])/gi)) found.add(m[1]);
  return [...found].filter(t => !/^(127\.|0\.0\.0\.0|localhost)/.test(parseTarget(t).ip || parseTarget(t).host || ''));
}
// Active testing tools: with an engagement active, these are refused against out-of-scope targets.
const ACTIVE_TOOL_RE = /(^|[\s;&|(\/])(nmap|masscan|rustscan|naabu|ffuf|gobuster|feroxbuster|dirsearch|nuclei|nikto|sqlmap|ghauri|dalfox|arjun|wpscan|hydra|medusa|netexec|nxc|crackmapexec|kerbrute|enum4linux(-ng)?|smbclient|impacket-\w+|evil-winrm|msfconsole|sslscan|testssl(\.sh)?|wafw00f|whatweb|katana|httpx|subfinder|amass|dnsx|responder|bloodhound-python|certipy)(\s|$)/i;
export function commandScopeCheck(cmd) {
  const e = loadEng(); if (!e || e.type === 'blueteam') return { block: false, msg: '' };
  const t = targetsInCommand(cmd); if (!t.length) return { block: false, msg: '' };
  const bad = checkScope(t, e).filter(r => r.verdict === 'OUT'); if (!bad.length) return { block: false, msg: '' };
  const list = bad.map(r => r.target).join(', ');
  if (ACTIVE_TOOL_RE.test(cmd)) return { block: true, msg: `⛔ refused: engagement "${e.name}" scope does not include ${list}, and this command runs an active testing tool against it. Do not test it. If the user confirms it is authorized, they can add it (engagement_start with the same name and an updated allow list), or rerun with force:true after their explicit OK.` };
  return { block: false, msg: `⚠ engagement "${e.name}": ${list} ${bad.length > 1 ? 'are' : 'is'} not in scope — fine for downloads/docs, but do not test it.` };
}
export const commandScopeWarning = (cmd) => commandScopeCheck(cmd).msg;
export function logCommand(cmd, where) {
  const e = loadEng(); if (!e) return;
  try { fs.appendFileSync(path.join(e.dir, 'commands.log'), `[${new Date().toISOString()}] (${where}) $ ${redact(cmd)}\n`); } catch {}
}

const TYPES = ['bugbounty', 'pentest', 'vapt', 'redteam', 'blueteam', 'ctf'];
export function engagementStart(a = {}) {
  if (!a.name) throw new Error('name is required');
  const type = String(a.type || '').toLowerCase().replace(/[\s_-]/g, '');
  if (!TYPES.includes(type)) throw new Error(`type must be one of ${TYPES.join(', ')}`);
  const allow = [].concat(a.allow || []).map(String).filter(Boolean), deny = [].concat(a.deny || []).map(String).filter(Boolean);
  if (type !== 'blueteam' && !allow.length) throw new Error('allow: list the in-scope assets (domains, *.wildcards, IPs, CIDRs). Offensive testing needs a defined scope.');
  if (['bugbounty', 'pentest', 'vapt', 'redteam'].includes(type) && !String(a.authorization || '').trim())
    throw new Error('authorization: say where the permission comes from (e.g. "HackerOne program acme, policy read 2026-12-10", "signed SOW #123 with Acme, window Dec 10-20"). Ask the user if you do not know it.');
  const name = slug(a.name), dir = path.join(ENG_ROOT, name);
  for (const d of ['', 'findings', 'evidence']) fs.mkdirSync(path.join(dir, d), { recursive: true, mode: 0o700 });
  const prev = loadEng(name);
  const e = { name, title: a.name, type, created: prev?.created || new Date().toISOString(), updated: new Date().toISOString(),
    scope: { allow, deny }, authorization: String(a.authorization || prev?.authorization || ''), rules: String(a.rules || prev?.rules || ''),
    window: String(a.window || prev?.window || ''), notes: String(a.notes || prev?.notes || ''), dir };
  saveEng(e);
  fs.mkdirSync(path.dirname(ACTIVE_FILE), { recursive: true }); fs.writeFileSync(ACTIVE_FILE, name);
  const notes = path.join(dir, 'notes.md'); if (!fs.existsSync(notes)) fs.writeFileSync(notes, `# ${a.name}\n\n`);
  const browserScope = allow.filter(r => !r.includes('/') && !net.isIP(r)).map(r => r.replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, ''));
  return { text: `${prev ? 'updated' : 'started'} engagement "${name}" (${type}) — now active.\n  folder: ${dir}\n  scope allow: ${allow.join(', ') || '—'}\n  scope deny: ${deny.join(', ') || '—'}\n  authorization: ${e.authorization || '—'}${e.rules ? `\n  rules: ${e.rules}` : ''}\n` +
    `Next: sec_playbooks for the methodology, scope_check before touching any target, finding_add for each confirmed issue, engagement_report at the end. Commands run with terminal_run are logged to commands.log.`,
    browserScope: { allow: browserScope, deny: deny.filter(r => !r.includes('/') && !net.isIP(r)) } };
}
export function engagementStatus(a = {}) {
  const all = (() => { try { return fs.readdirSync(ENG_ROOT).filter(n => fs.existsSync(path.join(ENG_ROOT, n, 'engagement.json'))); } catch { return []; } })();
  if (a.activate) { if (!all.includes(a.activate)) throw new Error(`no engagement "${a.activate}". Have: ${all.join(', ') || 'none'}`); fs.writeFileSync(ACTIVE_FILE, a.activate); }
  if (a.close) { try { fs.rmSync(ACTIVE_FILE); } catch {} return 'no engagement is active now (its folder is kept).'; }
  const e = loadEng();
  if (!e) return `no active engagement. ${all.length ? `Existing: ${all.join(', ')} (activate one with activate=<name>)` : 'Start one with engagement_start.'}`;
  const f = findings(e);
  const counts = {}; for (const x of f) counts[x.severity] = (counts[x.severity] || 0) + 1;
  return `active engagement "${e.name}" (${e.type}), started ${e.created.slice(0, 10)}\n  folder: ${e.dir}\n  scope allow: ${e.scope.allow.join(', ') || '—'}; deny: ${e.scope.deny.join(', ') || '—'}\n  authorization: ${e.authorization || '—'}${e.rules ? `\n  rules: ${e.rules}` : ''}\n` +
    `  findings: ${f.length}${f.length ? ' (' + SEVS.filter(s => counts[s]).map(s => `${counts[s]} ${s}`).join(', ') + ')' : ''}${all.length > 1 ? `\n  other engagements: ${all.filter(n => n !== e.name).join(', ')}` : ''}`;
}

// ---------- findings & redaction ----------
const SEVS = ['critical', 'high', 'medium', 'low', 'info'];
export function redact(s) {
  return String(s ?? '')
    .replace(/^((?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token|api-key)\s*:\s*)(.+)$/gim, (m, k, v) => k + (/^(bearer|basic|token)\s/i.test(v) ? v.split(/\s/)[0] + ' ' : '') + '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, 'eyJ[REDACTED-JWT]')
    .replace(/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, '$1[REDACTED]')
    .replace(/\b(gh[pousr]_|github_pat_|xox[abposr]-|sk_live_|rk_live_|sk-|AIza)[A-Za-z0-9_\-]{12,}/g, '$1[REDACTED]')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]')
    .replace(/([?&;\s"']|^)((?:access_?token|refresh_?token|id_?token|api_?key|apikey|secret|client_secret|password|passwd|pwd|session(?:id)?|auth|token|sig|signature)["']?\s*[=:]\s*["']?)([^&\s"',;}]{4,})/gim, '$1$2[REDACTED]');
}
function findings(e) {
  let files = []; try { files = fs.readdirSync(path.join(e.dir, 'findings')).filter(f => f.endsWith('.json')); } catch {}
  return files.map(f => { try { return JSON.parse(fs.readFileSync(path.join(e.dir, 'findings', f), 'utf8')); } catch { return null; } })
    .filter(Boolean).sort((a, b) => SEVS.indexOf(a.severity) - SEVS.indexOf(b.severity) || a.id - b.id);
}
export function findingAdd(a = {}) {
  const e = needEng(a.engagement);
  if (!a.title) throw new Error('title is required');
  const severity = String(a.severity || '').toLowerCase();
  if (!SEVS.includes(severity)) throw new Error(`severity must be one of ${SEVS.join(', ')}`);
  const warn = [];
  if (a.asset && e.type !== 'blueteam') { const r = checkScope([a.asset], e)[0]; if (r.verdict !== 'IN') warn.push(`⚠ asset ${a.asset} is OUT of scope (${r.why}). Out-of-scope findings are usually rejected and may break the rules of engagement — confirm with the user.`); }
  if (!a.steps && e.type !== 'blueteam') warn.push('⚠ no reproduction steps: a triager cannot verify it without them.');
  const id = findings(e).reduce((m, f) => Math.max(m, f.id), 0) + 1;
  const ev = [];
  for (const p of [].concat(a.files || [])) {   // copy evidence files (screenshots, HARs…) into the engagement
    const src = path.resolve(String(p).replace(/^~(?=\/|$)/, HOME));
    if (!fs.existsSync(src)) { warn.push(`⚠ evidence file not found: ${src}`); continue; }
    const dst = path.join(e.dir, 'evidence', `${String(id).padStart(3, '0')}-${path.basename(src)}`);
    if (/\.(har|txt|json|log|http|md)$/i.test(src) && fs.statSync(src).size < 20e6) fs.writeFileSync(dst, redact(fs.readFileSync(src, 'utf8')));
    else fs.copyFileSync(src, dst);
    ev.push(path.relative(e.dir, dst));
  }
  const f = { id, title: String(a.title), severity, asset: String(a.asset || ''), class: String(a.vulnClass || a.class || ''), cvss: String(a.cvss || ''), cwe: String(a.cwe || ''),
    status: String(a.status || 'confirmed'), created: new Date().toISOString(),
    description: redact(a.description), steps: redact(a.steps), impact: redact(a.impact), remediation: redact(a.remediation),
    request: redact(a.request), response: redact(short(a.response || '', 20000)), evidence: redact(a.evidence), files: ev };
  const base = path.join(e.dir, 'findings', `${String(id).padStart(3, '0')}-${slug(a.title)}`);
  fs.writeFileSync(base + '.json', JSON.stringify(f, null, 2));
  fs.writeFileSync(base + '.md', findingMd(f));
  return `finding #${id} [${severity}] "${f.title}" saved to ${base}.md (secrets in headers/bodies redacted)` + (warn.length ? '\n' + warn.join('\n') : '');
}
const fence = (s) => '```\n' + String(s).replace(/```/g, '`​``') + '\n```';
function findingMd(f) {
  const sec = (h, v, code) => v ? `\n### ${h}\n\n${code ? fence(v) : v}\n` : '';
  return `## #${f.id} ${f.title}\n\n| | |\n|---|---|\n| Severity | **${f.severity.toUpperCase()}**${f.cvss ? ` (CVSS ${f.cvss})` : ''} |\n| Asset | ${f.asset || '—'} |\n| Class | ${f.class || '—'}${f.cwe ? ` (${f.cwe})` : ''} |\n| Status | ${f.status} |\n` +
    sec('Description', f.description) + sec('Steps to reproduce', f.steps) + sec('Impact', f.impact) + sec('Request', f.request, true) + sec('Response', f.response, true) +
    sec('Evidence', f.evidence) + (f.files.length ? `\n### Evidence files\n\n${f.files.map(x => `- ${x}`).join('\n')}\n` : '') + sec('Remediation', f.remediation);
}
export function findingsList(a = {}) {
  const e = needEng(a.engagement); const f = findings(e);
  if (!f.length) return `engagement ${e.name}: no findings yet.`;
  return `engagement ${e.name}: ${f.length} finding(s)\n` + f.map(x => `  #${x.id} [${x.severity}] ${x.title}${x.asset ? ` — ${x.asset}` : ''}${x.status !== 'confirmed' ? ` (${x.status})` : ''}`).join('\n');
}
export function engagementReport(a = {}) {
  const e = needEng(a.engagement); const f = findings(e);
  const counts = SEVS.map(s => [s, f.filter(x => x.severity === s).length]);
  const blue = e.type === 'blueteam';
  const md = `# ${e.title || e.name} — ${blue ? 'Incident / Assessment' : 'Security Assessment'} Report\n\n` +
    `*Type:* ${e.type}  \n*Period:* ${e.created.slice(0, 10)} – ${new Date().toISOString().slice(0, 10)}${e.window ? `  \n*Window:* ${e.window}` : ''}  \n*Authorization:* ${e.authorization || '—'}\n\n` +
    `## Executive summary\n\n${a.summary || `${f.length} finding(s) were identified: ${counts.filter(c => c[1]).map(([s, n]) => `${n} ${s}`).join(', ') || 'none'}.`}\n\n` +
    `## Scope\n\n- In scope: ${e.scope.allow.join(', ') || '—'}\n- Out of scope: ${e.scope.deny.join(', ') || '—'}${e.rules ? `\n- Rules of engagement: ${e.rules}` : ''}\n\n` +
    `## Findings overview\n\n| # | Severity | Title | Asset |\n|---|---|---|---|\n` + (f.map(x => `| ${x.id} | ${x.severity} | ${x.title.replace(/\|/g, '\\|')} | ${x.asset || '—'} |`).join('\n') || '| — | — | none | — |') +
    `\n\n## Findings\n\n` + f.map(findingMd).join('\n---\n\n') + (a.appendix ? `\n## Appendix\n\n${a.appendix}\n` : '');
  const out = path.join(e.dir, `report-${new Date().toISOString().slice(0, 10)}.md`);
  fs.writeFileSync(out, md);
  return `report written to ${out} (${f.length} findings, ${md.length} chars). Review it before sending; evidence files are in ${path.join(e.dir, 'evidence')}.`;
}

// ---------- blue team: IOC extraction ----------
const PRIVATE_V4 = /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|22[4-9]\.|2[3-5]\d\.)/;
const BENIGN = /^(?:[a-z0-9-]+\.)*(?:w3\.org|schemas\.(?:xmlsoap|microsoft)\.(?:org|com)|example\.(?:com|org|net)|localhost)$/i;
export function iocExtract(a = {}) {
  let text = a.text ? String(a.text) : '';
  if (a.file) { const f = path.resolve(String(a.file).replace(/^~(?=\/|$)/, HOME)); const st = fs.statSync(f); if (st.size > 50e6) throw new Error('file is over 50 MB; extract a slice first'); text += '\n' + fs.readFileSync(f, 'utf8'); }
  if (!text.trim()) throw new Error('give text or file');
  const t = text.replace(/hxxp/gi, 'http').replace(/\[\.\]|\(\.\)|\{\.\}|\[dot\]/gi, '.').replace(/\[:\]/g, ':').replace(/\[@\]|\[at\]/gi, '@');
  const uniq = (arr) => [...new Set(arr)];
  const urls = uniq([...t.matchAll(/\b(?:https?|ftp):\/\/[^\s"'<>()\]]+/gi)].map(m => m[0].replace(/[.,;]+$/, '')))
    .filter(u => { try { return !BENIGN.test(new URL(u).hostname); } catch { return true; } });
  const emails = uniq([...t.matchAll(/\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/gi)].map(m => m[0].toLowerCase()));
  const ipv4 = uniq([...t.matchAll(/\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g)].map(m => m[0]));
  const ipv6 = uniq([...t.matchAll(/\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}\b/gi)].map(m => m[0].toLowerCase()).filter(x => net.isIPv6(x)));
  const domains = uniq([...t.matchAll(/\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,24})\b/gi)].map(m => m[0].toLowerCase()))
    .filter(d => !/\.(exe|dll|sys|txt|log|json|xml|html?|js|py|ps1|bat|zip|rar|7z|png|jpe?g|gif|pdf|docx?|xlsx?|evtx|pcap|bin|so|tmp|dat|ini|cfg|conf|php|aspx?|jsp)$/.test(d) && !emails.some(e => e.endsWith('@' + d)) && !BENIGN.test(d));
  const sha256 = uniq([...t.matchAll(/\b[a-f0-9]{64}\b/gi)].map(m => m[0].toLowerCase()));
  const sha1 = uniq([...t.matchAll(/\b[a-f0-9]{40}\b/gi)].map(m => m[0].toLowerCase()));
  const md5 = uniq([...t.matchAll(/\b[a-f0-9]{32}\b/gi)].map(m => m[0].toLowerCase()));
  const cves = uniq([...t.matchAll(/\bCVE-\d{4}-\d{4,7}\b/gi)].map(m => m[0].toUpperCase()));
  const attack = uniq([...t.matchAll(/\bT1\d{3}(?:\.\d{3})?\b/g)].map(m => m[0]));
  const defang = (s) => a.defang === false ? s : s.replace(/\./g, '[.]').replace(/^http/i, 'hxxp');
  const pub = ipv4.filter(i => !PRIVATE_V4.test(i)), priv = ipv4.filter(i => PRIVATE_V4.test(i));
  const sec = (h, arr, df) => arr.length ? `\n## ${h} (${arr.length})\n` + arr.slice(0, 500).map(x => `- ${df ? defang(x) : x}`).join('\n') + (arr.length > 500 ? `\n- … ${arr.length - 500} more` : '') : '';
  const body = sec('URLs', urls, true) + sec('Domains', domains, true) + sec('IPv4 (public)', pub, true) + sec('IPv4 (private/reserved)', priv) + sec('IPv6', ipv6) +
    sec('Emails', emails, true) + sec('SHA256', sha256) + sec('SHA1', sha1) + sec('MD5', md5) + sec('CVEs', cves) + sec('MITRE ATT&CK techniques', attack);
  return body ? `IOCs extracted${a.defang === false ? '' : ' (defanged)'} — treat as indicators to verify, not verdicts:` + body : 'no indicators found.';
}

export const SEC_TOOLS = {
  sec_playbooks: secPlaybooks, sec_playbook: secPlaybook, sec_toolkit: secToolkit,
  scope_check: scopeCheck, engagement_status: engagementStatus,
  finding_add: findingAdd, findings_list: findingsList, engagement_report: engagementReport, ioc_extract: iocExtract,
};
