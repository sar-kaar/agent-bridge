// Regression tests for the manager fixes: state, nesting, routing, early finish, paid lanes, down detection. Offline.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-mgr-')); process.env.AGENT_BRIDGE_STATE_DIR = T;
const KEYS = path.join(T, 'keysfile'); fs.writeFileSync(KEYS, 'sandbase=x\ngroq=x\nanthropic_claude=x\n'); process.env.AGENT_BRIDGE_PROVIDERS_FILE = KEYS;
const P = await import('../lib/providers.mjs'); const O = await import('../lib/orchestrator.mjs'); const S = await import('../lib/state.mjs');
const { _classify, delegate, delegateResult, hedged, delegateStop, pickLanes } = await import('../lib/superagent.mjs');
const root = new URL('..', import.meta.url).pathname;
const run = async (n, f) => { try { await f(); console.log('PASS', n); } catch (e) { console.log('FAIL', n, '\n', e); process.exitCode = 1; } };
const later = (ms, v) => new Promise(r => setTimeout(() => r(v), ms));

await run('wallet-billed lanes are never used unless asked for', () => {
  assert.ok(!P.liveProviders().includes('sandbase')); assert.ok(P.liveProviders({ includePaid: true }).includes('sandbase'));
  for (const t of Object.keys(P.ROUTES)) for (const n of ['sandbase', 'anthropic_claude']) assert.ok(!P.candidates(t).includes(n), `${t} -> ${n}`);
});
await run('auto mode routes inputFile to bulk; a check still means code', () => {
  assert.equal(_classify({ task: 'summarise', inputFile: '/x' }), 'bulk'); assert.equal(_classify({ task: 'x', cwd: '/tmp', check: 'true', input: 'y' }), 'code');
});
await run('inputFile refuses credential files, also through a symlink', async () => {
  const env = path.join(T, '.env'); fs.writeFileSync(env, 'A=1'); const link = path.join(T, 'notes.txt'); fs.symlinkSync(env, link);
  for (const f of [KEYS, env, link]) { const r = await delegate({ task: 'summarise', inputFile: f, wait: 5 }); assert.equal(r.status, 'failed'); assert.match(r.error, /refusing to send/); }
});
await run('early finish: a slow lane does not delay a clear answer', async () => {
  const t = Date.now(); const r = await P.settle([{ name: 'a', promise: later(10, { ok: true }) }, { name: 'b', promise: later(20, { ok: true }) }, { name: 'slow', promise: later(3000, { ok: true }) }], ok => ok.length >= 2, 50);
  assert.ok(Date.now() - t < 1000); assert.equal(r[2].skipped, true);
  const e = await P.settle([{ name: 'x', promise: Promise.reject(new Error('boom')) }]); assert.equal(e[0].error, 'boom');
});
await run('hedging: a slow lane is overtaken, a failing lane hands over, all failing gives null', async () => {
  const t = Date.now(); const f = { slow: () => later(3000, 'slow'), bad: () => Promise.reject(new Error('x')), good: () => later(10, 'good') };
  assert.equal(await hedged(['slow', 'bad', 'good'], n => f[n](), 50), 'good'); assert.ok(Date.now() - t < 1000);
  assert.equal(await hedged(['bad', 'bad'], n => f[n](), 50), null); assert.equal(await hedged([], n => f[n](), 50), null);
});
await run('bulk parts spread over lanes, strong models first', () => {
  const busy = {}, live = ['agnes', 'cerebras', 'groq'], got = [];
  for (let i = 0; i < 4; i++) { const l = pickLanes(live, busy)[0]; got.push(l); busy[l] = (busy[l] || 0) + 1; }
  assert.deepEqual(got, ['cerebras', 'groq', 'cerebras', 'groq']); assert.equal(pickLanes(['agnes'], {})[0], 'agnes');
});
await run('a parked lane is re-tested on request and only comes back when it really answers', async () => {
  const real = globalThis.fetch; let reply = 'OK'; const h = () => P.LLM_TOOLS.llm_health({ provider: 'mistral' });
  fs.appendFileSync(KEYS, 'mistral=x\nopencode_2=y\n'); assert.ok(P.liveProviders().includes('opencode_alt'), 'key names with digits load');
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }), { status: 200 });
  try { assert.equal((await h()).working, 0); assert.ok(!P.PROVIDERS.mistral); reply = '391'; assert.equal((await h()).working, 1); assert.ok(P.liveProviders().includes('mistral')); }
  finally { globalThis.fetch = real; }
});
await run('current outage messages of kilo, opencode and cline are recognised', () => {
  for (const m of ["Error: You've been signed out of Kilo. Run `kilo auth login`", 'Error: This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 1643.', '✖ model not supported (Request ID: abc)']) assert.ok(O.downReason('x'.repeat(500) + '\n' + m, 1), m);
});
await run('exit 0 answer that mentions rate limits is not "backend down"; a bare error is', () => {
  const answer = 'The login endpoint has no lockout.\n'.repeat(20) + 'Add a rate limit and return 401 unauthorized.';
  assert.equal(O.downReason(answer, 0), ''); assert.ok(O.downReason(answer, 1)); assert.ok(O.downReason('Error: Free usage limit reached', 0));
  assert.ok(O.downReason('x'.repeat(500) + '\nError: 429 too many requests', 0));
});
await run('a worker is recognised even when its environment was cleaned', () => {
  // flag set on the grandparent only, as with codex/cline -> MCP server
  const js = `import('${root}lib/state.mjs').then(s=>console.log(s.isNested()))`;
  const wrap = `require('child_process').spawnSync(process.execPath,['-e',${JSON.stringify(js)}],{env:{PATH:process.env.PATH,HOME:process.env.HOME},stdio:'inherit'})`;
  const go = (flag) => spawnSync(process.execPath, ['-e', wrap], { env: { ...process.env, AGENT_BRIDGE_NO_ORCHESTRATOR: flag }, encoding: 'utf8' }).stdout.trim();
  assert.equal(go('1'), 'true');
});
await run('delegate results are stored on disk and readable by id from another process', async () => {
  const r = await delegate({ task: 'summarise', inputFile: KEYS, wait: 5 });
  const js = `import('${root}lib/superagent.mjs').then(async s=>console.log(JSON.stringify(await s.delegateResult({id:'${r.id}',wait:0}))))`;
  const o = JSON.parse(execFileSync(process.execPath, ['-e', js], { encoding: 'utf8', env: process.env })); assert.equal(o.status, 'failed'); assert.equal(o.id, r.id);
  await assert.rejects(() => delegateResult({ id: 's0-99' }), /no delegate task/);
});
await run('daily caps reset and other processes\' counts are kept', () => {
  const f = path.join(T, 'provider-usage.json');
  fs.writeFileSync(f, JSON.stringify({ date: '2020-01-01', req: { groq: 1e9 }, tokens: {}, cooldown: {}, dead: { groq: 'x' } })); assert.ok(P.laneReady('groq'));
  fs.writeFileSync(f, JSON.stringify({ date: new Date().toISOString().slice(0, 10), req: { groq: 1e9 } })); assert.ok(!P.laneReady('groq')); fs.rmSync(f);
});
await run('usage log records who and what, never arguments or URLs', () => {
  S.logUse({ client: 'codex', server: 'orchestrator', tool: 'delegate', ok: true, ms: 5 });
  S.logUse({ client: 'codex', server: 'agent-bridge', tool: 'click', ok: false, ms: 5, error: 'no element "Secret Name" at https://t.example/a?token=abc' });
  const raw = fs.readFileSync(path.join(T, 'usage.jsonl'), 'utf8'); assert.doesNotMatch(raw, /Secret Name|t\.example/);
  const c = S.usageReport().clients.codex; assert.equal(c.orchestrator_calls, 1); assert.equal(c.failed, 1);
});
const mcp = (args, env = {}) => { const msgs = [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'test' } } }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }];
  return execFileSync(process.execPath, [root + 'mcp.mjs', ...args], { input: msgs.map(m => JSON.stringify(m)).join('\n') + '\n', encoding: 'utf8', env: { ...process.env, ...env } }).trim().split('\n').map(l => JSON.parse(l)); };
await run('server: rule in instructions, delegate always loaded, workers get no tools', () => {
  const [i, l] = mcp(['--orchestrator']); assert.match(i.result.instructions, /Orchestrator first/); const t = l.result.tools;
  assert.equal(t.find(x => x.name === 'delegate')._meta['anthropic/alwaysLoad'], true); assert.ok(t.find(x => x.name === 'usage_report'));
  for (const a of [[], ['--orchestrator']]) assert.equal(mcp(a, { AGENT_BRIDGE_NO_ORCHESTRATOR: '1' })[1].result.tools.length, 0);
  assert.ok(mcp([])[1].result.tools.length > 100);
});
await run('a task outlives the agent that started it, and can be stopped', async () => {
  const d = fs.mkdtempSync(path.join(T, 'p-')), bin = path.join(T, 'bin'); fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/bash\ncase "$*" in *LONG*) sleep 30;; esac\nsleep 1; echo hi > made.txt; echo finished\n'); fs.chmodSync(path.join(bin, 'codex'), 0o755);
  const env = { ...process.env, PATH: bin + ':' + process.env.PATH };
  const start = (task) => { const js = `import('${root}lib/superagent.mjs').then(async s=>{console.log((await s.delegate({mode:'code',task:'${task}',cwd:'${d}',wait:0})).id);process.exit(0)})`;
    return execFileSync(process.execPath, ['-e', js], { encoding: 'utf8', env }).trim(); };
  const r = await delegateResult({ id: start('make a file'), wait: 20 });   // the starting process is already gone
  assert.equal(r.status, 'done', JSON.stringify(r)); assert.ok(fs.existsSync(path.join(d, 'made.txt'))); assert.match(r.result.output, /agent_restore id=\d+-\d+/);
  assert.match(O.agentRestore({ id: r.result.job }), /moved to/); assert.ok(!fs.existsSync(path.join(d, 'made.txt')));
  const id = start('LONG'); await later(1500); assert.match(await delegateStop(id, O.agentStop), /stopped/); assert.equal((await delegateResult({ id, wait: 0 })).status, 'stopped');
});
fs.rmSync(T, { recursive: true, force: true });
process.exit(process.exitCode || 0);
