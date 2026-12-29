// node tests/test_security.mjs — playbooks, toolkit, engagements, scope, findings/redaction, report, IOCs, sec_scan guards.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-sec-test-'));
process.env.AGENT_BRIDGE_ENGAGEMENTS_DIR = path.join(T, 'eng');
process.env.AGENT_BRIDGE_TERMINAL_SHOW = '0';
process.env.AGENT_BRIDGE_SCOPE_ALL_FILE = path.join(T, 'scope-all');   // not the user's live switch
const S = await import('../lib/security.mjs');
const { secScan } = await import('../lib/scans.mjs');
let fail = 0;
const run = async (name, fn) => { try { await fn(); console.log('PASS', name); } catch (e) { fail++; console.log('FAIL', name, '\n', e); } };

await run('playbooks: search, category, read, file guard', async () => {
  const all = S.secPlaybooks({});
  assert.match(all, /## blueteam[\s\S]*blue-incident-response/);
  assert.match(S.secPlaybooks({ query: 'incident response' }), /blue-incident-response/);
  assert.match(S.secPlaybooks({ category: 'blueteam' }), /blue-log-triage/);
  assert.match(S.secPlaybook({ name: 'blue-log-triage' }), /# Log triage/);
  assert.throws(() => S.secPlaybook({ name: 'blue-log-triage', file: '../../etc/passwd' }), /inside the playbook/);
  assert.throws(() => S.secPlaybook({ name: 'nope-nope' }), /no playbook/);
});

await run('toolkit lists categories and wordlists', async () => {
  const t = S.secToolkit({}); assert.match(t, /## web testing/); assert.match(t, /## blue team & forensics/); assert.match(t, /wordlists/);
  assert.throws(() => S.secToolkit({ category: 'zzz' }), /no category/);
});

await run('engagement_start requires scope and authorization for offensive work', async () => {
  assert.throws(() => S.engagementStart({ name: 'x', type: 'pentest', allow: ['a.com'] }), /authorization/);
  assert.throws(() => S.engagementStart({ name: 'x', type: 'bugbounty', authorization: 'h1' }), /allow/);
  assert.throws(() => S.engagementStart({ name: 'x', type: 'hacking' }), /type must be/);
  const r = S.engagementStart({ name: 'Acme H1', type: 'bugbounty', allow: ['*.acme.com', 'api.acme.io', '10.10.0.0/16', '2001:db8::/32'], deny: ['admin.acme.com'], authorization: 'HackerOne acme policy 2026-12-10' });
  assert.match(r.text, /started engagement "acme-h1"/);
  assert.deepEqual(r.browserScope.allow, ['*.acme.com', 'api.acme.io']);
  assert.match(S.engagementStatus({}), /active engagement "acme-h1"/);
});

await run('scope_check: wildcards, deny wins, CIDR v4/v6, URLs, ports', async () => {
  const out = S.scopeCheck({ targets: ['https://www.acme.com/login', 'acme.com', 'admin.acme.com', 'evil.com', '10.10.3.4', '10.11.0.1', 'api.acme.io:8443', '2001:db8::1', 'http://[2001:db9::1]/'] });
  const line = (t) => out.split('\n').find(l => l.includes(` ${t} `));
  assert.match(line('https://www.acme.com/login'), /IN/); assert.match(line('acme.com'), /IN/);
  assert.match(line('admin.acme.com'), /OUT.*denied/); assert.match(line('evil.com'), /OUT/);
  assert.match(line('10.10.3.4'), /IN/); assert.match(line('10.11.0.1'), /OUT/); assert.match(line('api.acme.io:8443'), /IN/);
  assert.match(line('2001:db8::1'), /IN/); assert.match(line('http://[2001:db9::1]/'), /OUT/);
});

await run('terminal guard: active tools refused out of scope, other commands only warned', async () => {
  assert.equal(S.commandScopeCheck('nmap -sV evil.com').block, true);
  assert.equal(S.commandScopeCheck('ffuf -u https://admin.acme.com/FUZZ -w x').block, true);
  assert.equal(S.commandScopeCheck('nmap -sV www.acme.com 10.10.1.1').block, false);
  const g = S.commandScopeCheck('git clone https://github.com/x/y'); assert.equal(g.block, false); assert.match(g.msg, /not in scope/);
  assert.equal(S.commandScopeCheck('ls -la /tmp').msg, '');
});

await run('findings: redaction, scope warning, list order, report', async () => {
  const ev = path.join(T, 'req.txt'); fs.writeFileSync(ev, 'GET / HTTP/1.1\nCookie: sid=abcdef123456\nAuthorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXZhbHVl\n');
  const r1 = S.findingAdd({ title: 'IDOR on invoices', severity: 'high', asset: 'https://api.acme.io/v1/invoices/2', steps: '1. login as A\n2. GET invoice of B',
    request: 'GET /v1/invoices/2 HTTP/1.1\nHost: api.acme.io\nAuthorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXZhbHVl\nCookie: session=supersecretvalue\n',
    response: '{"owner":"B","api_key":"sk-abcdefghijklmnopqrstuvwx","password":"hunter22"}', files: [ev] });
  assert.match(r1, /finding #1 \[high\]/); assert.doesNotMatch(r1, /OUT of scope/);
  const r2 = S.findingAdd({ title: 'Info leak', severity: 'low', asset: 'evil.com' }); assert.match(r2, /OUT of scope/); assert.match(r2, /no reproduction steps/);
  S.findingAdd({ title: 'RCE', severity: 'critical', asset: 'www.acme.com', steps: 'x' });
  const dir = path.join(process.env.AGENT_BRIDGE_ENGAGEMENTS_DIR, 'acme-h1');
  const md = fs.readFileSync(path.join(dir, 'findings', fs.readdirSync(path.join(dir, 'findings')).find(f => f.startsWith('001') && f.endsWith('.md'))), 'utf8');
  for (const secret of ['supersecretvalue', 'c2lnbmF0dXJlLXZhbHVl', 'hunter22', 'sk-abcdefghijklmnop']) assert.ok(!md.includes(secret), `leaked ${secret}`);
  assert.match(md, /Authorization: Bearer \[REDACTED\]/);
  const evf = fs.readdirSync(path.join(dir, 'evidence'))[0]; assert.ok(!fs.readFileSync(path.join(dir, 'evidence', evf), 'utf8').includes('abcdef123456'), 'evidence file redacted');
  const list = S.findingsList({}); assert.ok(list.indexOf('RCE') < list.indexOf('IDOR') && list.indexOf('IDOR') < list.indexOf('Info leak'), 'sorted by severity');
  const rep = S.engagementReport({}); const f = rep.match(/written to (\S+)/)[1]; const txt = fs.readFileSync(f, 'utf8');
  assert.match(txt, /HackerOne acme policy/); assert.match(txt, /\| 3 \| critical \| RCE/); assert.ok(!txt.includes('hunter22'));
});

await run('command log records terminal commands, redacted', async () => {
  S.logCommand('curl -H "Authorization: Bearer abc.def.ghi" "https://www.acme.com/?token=zzzzsecret"', 'terminal 1');
  const log = fs.readFileSync(path.join(process.env.AGENT_BRIDGE_ENGAGEMENTS_DIR, 'acme-h1', 'commands.log'), 'utf8');
  assert.match(log, /terminal 1/); assert.ok(!log.includes('zzzzsecret'));
});

await run('ioc_extract: defanged input, hashes, private vs public IPs, CVE/ATT&CK', async () => {
  const txt = 'beacon to hxxp://evil-c2[.]badsite[.]net/gate.php from 10.0.0.5 and 185.220.101.7; dropper a.exe sha256 ' + 'a'.repeat(64) +
    ' md5 ' + 'b'.repeat(32) + ' mail attacker@bad-domain.ru exploits CVE-2021-44228 technique T1059.001 see http://www.w3.org/1999/xhtml';
  const o = S.iocExtract({ text: txt });
  assert.match(o, /hxxp:\/\/evil-c2\[\.\]badsite\[\.\]net\/gate\[\.\]php/); assert.match(o, /IPv4 \(public\) \(1\)\n- 185\[\.\]220/);
  assert.match(o, /private\/reserved\) \(1\)\n- 10\.0\.0\.5/); assert.match(o, /SHA256 \(1\)/); assert.match(o, /MD5 \(1\)/);
  assert.match(o, /Domains \(1\)\n- evil-c2\[\.\]badsite\[\.\]net/); assert.match(o, /CVE-2021-44228/); assert.match(o, /T1059\.001/); assert.doesNotMatch(o, /a\[\.\]exe/); assert.doesNotMatch(o, /w3\[\.\]org/);
  assert.match(S.iocExtract({ text: 'x 1.2.3.4', defang: false }), /- 1\.2\.3\.4/);
});

await run('sec_scan: lists recipes, validates params, enforces scope, no option injection', async () => {
  assert.match(await secScan({}), /nmap_top[\s\S]*tshark_summary/);
  await assert.rejects(secScan({ recipe: 'nmap_top', target: 'evil.invalid' }), /not in engagement "acme-h1" scope/);
  await assert.rejects(secScan({ recipe: 'nmap_top', target: 'www.acme.invalid; rm -rf /' }), /not allowed/);
  await assert.rejects(secScan({ recipe: 'nmap_top', target: '-iL/etc/passwd' }), /may not start with "-"/);
  await assert.rejects(secScan({ recipe: 'nmap_top', target: 'www.acme.invalid', params: { extra: '1' } }), /unknown param/);
  await assert.rejects(secScan({ recipe: 'nmap_top', target: 'www.acme.invalid', params: { top: '99999' } }), /not allowed/);
  await assert.rejects(secScan({ recipe: 'ffuf_dir', target: 'https://www.acme.invalid/admin' }), /not allowed/);   // needs FUZZ
});

await run('sec_scan against an in-scope local target actually runs (nmap on 127.0.0.1)', async () => {
  S.engagementStart({ name: 'lab', type: 'ctf', allow: ['127.0.0.1'] });
  const r = await secScan({ recipe: 'nmap_ports', target: '127.0.0.1', params: { ports: '1' }, timeoutSec: 60 });
  assert.match(r, /sec_scan nmap_ports 127\.0\.0\.1/); assert.match(r, /127\.0\.0\.1/);
  assert.match(fs.readFileSync(path.join(process.env.AGENT_BRIDGE_ENGAGEMENTS_DIR, 'lab', 'commands.log'), 'utf8'), /nmap -Pn -sV -sC -p 1/);
});

await run('engagement close / activate', async () => {
  assert.match(S.engagementStatus({ close: true }), /no engagement is active/);
  assert.match(S.engagementStatus({}), /no active engagement[\s\S]*acme-h1/);
  assert.match(S.engagementStatus({ activate: 'acme-h1' }), /active engagement "acme-h1"/);
  assert.equal(S.commandScopeCheck('nmap evil.com').block, true);
});

fs.rmSync(T, { recursive: true, force: true });
console.log(fail ? `${fail} FAILED` : 'all passed'); process.exit(fail ? 1 : 0);
