// Limit memory: reset times, growing pauses, recovery, retired models, waiting and resuming. Offline (fetch is faked).
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import assert from 'node:assert/strict';
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-lim-')); process.env.AGENT_BRIDGE_STATE_DIR = T; const KEYS = path.join(T, 'keysfile'); fs.writeFileSync(KEYS, 'groq=k1\ncerebras=k2\nmistral=k3\n'); process.env.AGENT_BRIDGE_PROVIDERS_FILE = KEYS;
const L = await import('../lib/limits.mjs'), P = await import('../lib/providers.mjs'), O = await import('../lib/orchestrator.mjs'), M = await import('../lib/team.mjs');
const run = async (n, f) => { try { await f(); console.log('PASS', n); } catch (e) { console.log('FAIL', n, '\n', e); process.exitCode = 1; } };
const H = 3600e3, D = 24 * H, now = Date.parse('2026-12-29T06:00:00Z'), hd = (o) => new Headers(o); const near = (t, x, tol = 2000) => assert.ok(t && Math.abs(t - x) <= tol, `${t && new Date(t).toISOString()} != ${new Date(x).toISOString()}`);
await run('stated reset times are understood', () => {
  near(L.statedReset(hd({ 'retry-after': '120' }), '', now), now + 120e3); near(L.statedReset(hd({ 'retry-after': 'Wed, 30 Dec 2026 06:00:00 GMT' }), '', now), now + D);
  near(L.statedReset(null, 'Rate limit reached. Please try again in 7m12.5s.', now), now + 432.5e3); near(L.statedReset(null, "You've hit your usage limit. Try again in 3 days 4 hours.", now), now + 3 * D + 4 * H);
  near(L.statedReset(null, '{"retryDelay": "34s"}', now), now + 34e3); near(L.statedReset(null, 'quota resets at 2027-01-15T00:00:00Z', now), Date.parse('2027-01-15T00:00:00Z')); near(L.statedReset(null, 'usage limit, try again at Jan 5th, 2027 9:30 AM', now), Date.parse('Jan 5, 2027 9:30 AM'));
  near(L.statedReset(hd({ 'x-ratelimit-reset': String(now + 5 * H) }), '', now), now + 5 * H); assert.equal(L.statedReset(null, 'model has 128000 tokens', now), null); assert.equal(L.statedReset(null, 'try again in 900 days', now), null);
});
await run('the reason is recognised', () => { for (const [s, b, k] of [[429, 'Too many requests', 'rate'], [429, 'Free usage limit reached', 'quota'], [429, 'Limit 30 requests per minute (RPM)', 'rate'], [429, 'monthly quota exceeded', 'quota'], [402, '', 'credit'], [429, 'PROMOTION_MODEL_LIMIT_REACHED Sign up for free', 'quota'], [401, 'x', 'auth'], [0, 'Please log in', 'auth'], [503, 'oops', 'down']]) assert.equal(L.classifyLimit(s, null, b).kind, k, b); });
await run('pauses grow only after a new failure, survive midnight, and a new key starts clean', () => {
  const q = { kind: 'quota' }; let t = now; const waits = []; for (let i = 0; i < 9; i++) { L.block('x', q, { fp: 'a', now: t }); L.block('x', q, { fp: 'a', now: t + 1 }); const e = L.allLimits().x; waits.push((e.until - t) / H); t = e.until; }
  assert.deepEqual(waits, [1, 3, 6, 12, 24, 72, 168, 168, 168]); assert.ok(L.blocked('x', { fp: 'a', now: t - 1 })); assert.equal(L.blocked('x', { fp: 'a', now: t }).due, true); assert.equal(L.blocked('x', { fp: 'NEW', now: t - 1 }), null); L.unblock('x');
});
let reply; const calls = []; globalThis.fetch = async (u, o) => { calls.push(String(u)); return reply(String(u), o); }; const J = (s, b, h) => new Response(typeof b === 'string' ? b : JSON.stringify(b), { status: s, headers: h }); const say = (t) => J(200, { choices: [{ message: { content: t } }] });
await run('a lane out for days is not called again, the others take over, and it returns by itself after a test', async () => {
  reply = (u) => /groq/.test(u) ? J(429, 'monthly quota exceeded, try again in 20 days') : say('hi'); const only = ['groq', 'cerebras']; const r = await P.complete({ prompt: 'x', provider: undefined, task: 'default' }); assert.ok(r.text); await P.health('groq');
  assert.ok(!P.laneReady('groq')); assert.match(P.limitsStatus().out.join(), /groq: quota, back in 20 days/); calls.length = 0; for (let i = 0; i < 3; i++) await P.complete({ prompt: 'x' }); assert.ok(!calls.some(u => /groq/.test(u)));
  const f = path.join(T, 'limits.json'), j = JSON.parse(fs.readFileSync(f)); j.out.groq.until = Date.now() - 1; fs.writeFileSync(f, JSON.stringify(j)); assert.ok(!P.laneReady('groq')); reply = () => say('391'); await P.recover(); assert.ok(P.laneReady('groq')); assert.ok(P.liveProviders().includes('mistral'), 'parked lane with a working key returned too');
});
await run('retired models are replaced from the live list', async () => {
  reply = (u, o) => /\/models/.test(u) ? J(200, { data: [{ id: 'whisper-9' }, { id: 'new/gpt-oss-300b' }] }) : /new\/gpt-oss-300b/.test(o.body) ? say('fresh') : J(404, 'model not found'); const r = await P.complete({ prompt: 'x', provider: 'groq' }); assert.equal(r.model, 'new/gpt-oss-300b');
});
await run('a bad score fades, and code jobs go to the least busy agent', async () => {
  const st = (h) => ({ groq: { ok: 0.1, secs: 5, n: 9, at: Date.now() - h * H } }); assert.ok(P.laneScore('groq', st(0)) < 0.2 && P.laneScore('groq', st(24)) > 0.6);
  const bin = path.join(T, 'bin'); fs.mkdirSync(bin); for (const n of ['codex', 'kilo', 'agy', 'opencode']) fs.writeFileSync(path.join(bin, n), '#!/bin/sh\n', { mode: 0o755 }); const old = process.env.PATH; process.env.PATH = bin + ':' + old;
  const { spawn } = await import('node:child_process'); const code = `const {claimCoder}=await import(${JSON.stringify(new URL('../lib/superagent.mjs', import.meta.url).href)});const t={id:'s'+process.pid+'-1',kind:'code',status:'running'};await claimCoder(t);console.log(t.agent);setTimeout(()=>{},3000)`;   // real processes, same instant
  const got = (await Promise.all([1, 2, 3, 4].map(() => new Promise(r => { let o = ''; const c = spawn(process.execPath, ['--input-type=module', '-e', code]); c.stdout.on('data', d => o += d); c.on('close', () => r(o.trim())); })))).sort();
  process.env.PATH = old; assert.deepEqual(got, ['agy', 'codex', 'kilo', 'opencode']);
});
await run('command-line agents: the printed reset time is used', () => { const t = "Error: You've hit your usage limit. Try again in 6 days."; O.markDown('codex', O.downReason(t), t); const d = O.downInfo('codex'); assert.ok(d.mins > 5.9 * 1440 && d.kind === 'quota', JSON.stringify(d)); L.unblock('cli:codex'); });
await run('a team run that loses every lane is saved and resumes without redoing finished work', async () => {
  const plan = JSON.stringify({ subtasks: [{ id: 't1', type: 'text', instructions: 'one', acceptance: ['x'] }, { id: 't2', type: 'text', instructions: 'two', acceptance: ['x'], deps: ['t1'] }] }); let dead = false; const worked = [];
  M._setCodex(async () => { throw new Error('off'); }); const names = () => Object.keys(P.PROVIDERS).filter(n => !P.PROVIDERS[n].paid);
  M._model.call = async (lane, p) => { if (dead) { for (const n of names()) L.block(n, { kind: 'quota', until: Date.now() + 9 * D }); throw new Error('429'); } const w = /^You are a worker/.test(p); if (w) { const two = /\ntwo\n/.test(p); worked.push(two ? 2 : 1); if (!two) dead = !globalThis.back; return { text: two ? 'B' : 'A', usage: 1 }; } return { usage: 1, text: /lead planner\. Split/.test(p) ? plan : '{"pass":true,"findings":[]}' }; };
  const t = { id: 's9-1', notes: [], jobs: [] }; await assert.rejects(M.teamTask(t, { task: 'x', depth: 'fast' })); assert.deepEqual(worked, [1]); for (const n of names()) L.unblock(n); dead = false; globalThis.back = true;
  const t2 = { id: 's9-2', notes: [], jobs: [] }; await M.teamTask(t2, { ...M.resumeInfo('s9-1'), resume: 's9-1' }); assert.equal(t2.status, 'done', JSON.stringify(t2)); assert.deepEqual(worked, [1, 2]); assert.match(t2.result.answer, /A[\s\S]*B/);
});
fs.rmSync(T, { recursive: true, force: true });
