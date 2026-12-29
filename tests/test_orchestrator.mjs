// Orchestrator tests with FAKE worker CLIs on PATH (no real models are called).
// Run: node tests/test_orchestrator.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-orch-test-'));
const BIN = path.join(T, 'bin'); fs.mkdirSync(BIN);
process.env.AGENT_BRIDGE_JOBS_DIR = path.join(T, 'jobs'); process.env.AGENT_BRIDGE_STATE_DIR = path.join(T, 'state');
process.env.PATH = BIN + ':' + process.env.PATH;
const CALLS = path.join(T, 'calls.log');

const sh = (name, body) => { fs.writeFileSync(path.join(BIN, name), `#!/bin/bash\necho "${name} $*" >> ${CALLS}\n${body}\n`); fs.chmodSync(path.join(BIN, name), 0o755); };
// opencode: "DOWN" → usage-limit error (exit 0, like the real one); else list its folder, append to script.py, coloured output
sh('opencode', `task="\${@: -1}"
if [[ "$task" == *DOWN* ]]; then printf '\\e[91m\\e[1mError: \\e[0mFree usage limit reached.\\n'; exit 0; fi
echo "FILES: $(ls -A | tr '\\n' ' ')"
[ -f script.py ] && echo "print('edited')" >> script.py
echo "new" > made.txt
printf '\\e[32mfinished\\e[0m\\n'`);
// kilo: run writes broken.py (broken unless the task says FIX); session list reports the last folder
sh('kilo', `if [ "$1" = session ]; then d=$(cat ${T}/kilo_dir); now=$(($(date +%s%3N)+0)); echo "[{\\"id\\":\\"ses_kilo1\\",\\"directory\\":\\"$d\\",\\"created\\":$now}]"; exit 0; fi
dir="$3"; echo "$dir" > ${T}/kilo_dir; task="\${@: -1}"
if [[ "$task" == *FIX* ]]; then echo "x = 1" > "$dir/broken.py"; else echo "x = (" > "$dir/broken.py"; fi
echo "wrote broken.py"`);
// cline: JSON events; history reports our pid
sh('cline', `if [ "$1" = history ]; then echo "[{\\"sessionId\\":\\"cl_123\\",\\"pid\\":$(cat ${T}/cline_pid),\\"cwd\\":\\"x\\",\\"startedAt\\":\\"2020-01-01\\"}]"; exit 0; fi
echo $$ > ${T}/cline_pid
if [[ "$*" == *FLAKY* ]] && [[ "$*" != *"continues an earlier task"* ]]; then echo "half" > half.txt; echo '{"type":"error","message":"Failed to process successful response: TypeError: The socket connection was closed unexpectedly (ECONNRESET)"}'; exit 1; fi
if [ "$1" = --id ]; then echo '{"type":"error","message":"JSON output mode requires a prompt argument or piped stdin (interactive mode is unsupported)"}'; exit 1; fi
if [[ "$*" == *"continues an earlier task"* ]] && [[ "$*" == *FLAKY* ]]; then [ -f half.txt ] && echo "done" > finished.txt; echo '{"type":"run_result","text":"resumed and finished"}'; exit 0; fi
echo '{"type":"agent_event","event":{"type":"content_start","contentType":"reasoning","reasoning":"Think"}}'
echo '{"type":"agent_event","event":{"type":"content_start","contentType":"reasoning","reasoning":"ing hard"}}'
echo '{"type":"agent_event","event":{"type":"content_end","contentType":"reasoning","reasoning":"Thinking hard"}}'
echo '{"type":"agent_event","event":{"type":"content_start","contentType":"tool","toolName":"read_file","input":{"path":"a.txt"}}}'
echo '{"type":"agent_event","event":{"type":"content_end","contentType":"tool","toolName":"read_file","output":"hello"}}'
echo '{"type":"run_result","text":"The answer is 42."}'`);
sh('clixad', `echo "Sorry, clixad is down due to high demand. Try again later."; exit 0`);

const O = await import('../lib/orchestrator.mjs');
const HEALTH = path.join(T, 'state', 'limits.json');
const run = async (name, fn) => { fs.rmSync(HEALTH, { force: true }); try { await fn(); console.log('PASS', name); } catch (e) { console.log('FAIL', name, '\n', e); process.exitCode = 1; } };
const proj = () => { const d = fs.mkdtempSync(path.join(T, 'proj-')); fs.writeFileSync(path.join(d, 'script.py'), "print('orig')\n"); fs.writeFileSync(path.join(d, 'SESSION-HANDOFF.md'), 'secret notes'); fs.writeFileSync(path.join(d, '.env'), 'KEY=1'); return d; };
const jobId = (s) => s.match(/job (\d+)/)[1];

await run('isolation: worker sees only listed files; output copied back with backup; restore undoes it', async () => {
  const d = proj();
  const r = await O.agentRun({ agent: 'opencode', task: 'edit', cwd: d, files: ['script.py'], wait: 20 });
  assert.match(r, /\] done/);
  assert.match(r, /FILES: script\.py\s*$/m, 'worker should see only script.py');
  assert.doesNotMatch(r, /\x1b\[/, 'ANSI stripped');
  assert.match(fs.readFileSync(path.join(d, 'script.py'), 'utf8'), /edited/);
  assert.ok(fs.existsSync(path.join(d, 'made.txt')));
  const id = jobId(r);
  const u = O.agentRestore({ id });
  assert.match(u, /restored script\.py/);
  assert.equal(fs.readFileSync(path.join(d, 'script.py'), 'utf8'), "print('orig')\n");
  assert.ok(!fs.existsSync(path.join(d, 'made.txt')), 'created file moved out');
});

await run('check failure blocks done + copy-back; agent_send continues session and passes', async () => {
  const d = proj();
  const r = await O.agentRun({ agent: 'kilo', task: 'write it', cwd: d, check: 'python3 -m py_compile broken.py', wait: 20 });
  assert.match(r, /check_failed/); assert.match(r, /FAILED/);
  assert.ok(!fs.existsSync(path.join(d, 'broken.py')), 'nothing copied back on failed check');
  const id = jobId(r);
  const f = await O.agentSend({ id, message: 'FIX it', wait: 20 });
  assert.match(f, /session ses_kilo1/); assert.match(f, /\] done/); assert.match(f, /PASSED/);
  assert.match(fs.readFileSync(CALLS, 'utf8'), /kilo run --dir \S+ -s ses_kilo1 FIX it/);
  assert.equal(fs.readFileSync(path.join(d, 'broken.py'), 'utf8'), 'x = 1\n');
});

await run('fallback: backend down (exit 0 with "high demand") moves the task to the next agent', async () => {
  const d = proj();
  const r = await O.agentRun({ agent: 'clixad', task: 'analyse', cwd: d, fallback: ['opencode'], wait: 20 });
  assert.match(r, /fallback: job \d+ \[clixad\] failed — backend unavailable: .*high demand/);
  assert.match(r, /\[opencode\] done/);
});

await run('fallback disabled → reported as unavailable, not done', async () => {
  const r = await O.agentRun({ agent: 'opencode', task: 'DOWN please', cwd: proj(), fallback: false, wait: 20 });
  assert.match(r, /failed \(exit 0\) — backend unavailable: Error: Free usage limit reached/);
  assert.doesNotMatch(r, /Follow up/);
});

await run('health memory: a backend that reported down is skipped up front on the next job, and fallback avoids it', async () => {
  const r1 = await O.agentRun({ agent: 'opencode', task: 'DOWN please', cwd: proj(), fallback: false, wait: 20 });
  assert.match(r1, /Free usage limit reached/);
  assert.match(fs.readFileSync(HEALTH, 'utf8'), /opencode/);
  const r2 = await O.agentRun({ agent: 'opencode', task: 'edit', cwd: proj(), fallback: ['cline'], wait: 20 });
  assert.match(r2, /skipped opencode: its backend reported .*Free usage limit reached.* → using cline/);
  assert.match(r2, /\[cline\] done/);
  const r3 = await O.agentRun({ agent: 'opencode', task: 'edit', cwd: proj(), fallback: false, noSkip: true, wait: 20 });
  assert.match(r3, /\[opencode\] done/);   // forced run succeeds → mark cleared
  assert.doesNotMatch(fs.readFileSync(HEALTH, 'utf8'), /opencode/);
  assert.match(await O.agentsList(), /kilocode: .*same binary/);
});

await run('cline JSON becomes readable text; session found by pid', async () => {
  const r = await O.agentRun({ agent: 'cline', task: 'q', wait: 20 });
  assert.match(r, /💭 Thinking hard/); assert.match(r, /→ read_file\(\{"path":"a.txt"\}\)/); assert.match(r, /← hello/);
  assert.match(r, /final answer ---\nThe answer is 42\./); assert.doesNotMatch(r, /"agent_event"/);
  assert.match(r, /agent_send id=\d+/);
});

await run('isolate:false warns about private files, snapshots, restore reverts', async () => {
  const d = proj();
  const r = await O.agentRun({ agent: 'opencode', task: 'edit', cwd: d, isolate: false, wait: 20 });
  assert.match(r, /SESSION-HANDOFF\.md \(looks private\)/); assert.match(r, /\.env \(looks private\)/);
  assert.match(r, /script\.py \(modified\)/); assert.match(r, /made\.txt \(added\)/);
  O.agentRestore({ id: jobId(r) });
  assert.equal(fs.readFileSync(path.join(d, 'script.py'), 'utf8'), "print('orig')\n");
  assert.ok(!fs.existsSync(path.join(d, 'made.txt')));
});

await run('isolate:false refuses the home folder', async () => {
  await assert.rejects(O.agentRun({ agent: 'opencode', task: 'x', cwd: os.homedir(), isolate: false }), /home folder/);
});

await run('files outside cwd are refused', async () => {
  await assert.rejects(O.agentRun({ agent: 'opencode', task: 'x', cwd: proj(), files: ['../../etc/passwd'] }), /must be inside cwd/);
});

await run('agent_run_all runs every agent, side by side, nothing copied back', async () => {
  const d = proj();
  const r = await O.agentRunAll({ task: 'compare', cwd: d, files: ['script.py'], agents: ['opencode', 'cline'], wait: 20 });
  assert.match(r, /===== opencode/); assert.match(r, /===== cline/); assert.match(r, /all finished/);
  assert.equal(fs.readFileSync(path.join(d, 'script.py'), 'utf8'), "print('orig')\n");
  const g = r.match(/group (g\d+)/)[1];
  assert.match(await O.agentResult({ id: g, wait: 0 }), /The answer is 42/);
});

await run('persistence: after a restart (new process) a job can be read, continued and listed by its key', async () => {
  const d = proj();
  const r = await O.agentRun({ agent: 'kilo', task: 'write it', cwd: d, check: 'python3 -m py_compile broken.py', wait: 20 });
  assert.match(r, /check_failed/);
  const key = r.match(/persistent id (\d+-\d+)/)[1];
  // a job that was mid-run when its MCP process died, and one whose worker is still running unsupervised
  const fake = (k, pid) => { fs.mkdirSync(path.join(process.env.AGENT_BRIDGE_JOBS_DIR, k), { recursive: true });
    fs.writeFileSync(path.join(process.env.AGENT_BRIDGE_JOBS_DIR, k, 'job.json'), JSON.stringify({ id: '1', agent: 'cline', task: 'half done', status: 'running', pid, dir: path.join(process.env.AGENT_BRIDGE_JOBS_DIR, k), logPath: '/nonexistent', started: Date.now(), cwd: d, opts: {} })); };
  fake('999999-1', 999999); fake('999998-1', process.pid);
  const script = `const O = await import(${JSON.stringify(path.resolve('lib/orchestrator.mjs'))});
    console.log('RESULT:', await O.agentResult({ id: '${key}', wait: 0 }));
    console.log('SEND:', await O.agentSend({ id: '${key}', message: 'FIX it', wait: 20 }));
    console.log('LOST:', await O.agentResult({ id: '999999-1', wait: 0 }));
    console.log('ORPHAN:', await O.agentResult({ id: '999998-1', wait: 0 }));
    console.log('JOBS:', O.agentJobs());`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: process.env, timeout: 60000 });
  assert.match(out, /RESULT: job \d+-\d+ \[kilo\] check_failed/);
  assert.match(out, /SEND: sent follow-up to kilo session ses_kilo1/); assert.match(out, /\] done/);
  assert.equal(fs.readFileSync(path.join(d, 'broken.py'), 'utf8'), 'x = 1\n', 'follow-up output copied back');
  assert.match(out, /LOST: job 999999-1 \[cline\] lost/);
  assert.match(out, /ORPHAN: job 999998-1 \[cline\] orphaned — still running as pid/);
  assert.match(O.agentJobs(), /Earlier jobs[\s\S]*999999-1: cline — lost/);
});

await run('workers outside PATH (e.g. ~/.opencode/bin) are still found and run', async () => {
  const home = path.join(T, 'home'); const ob = path.join(home, '.opencode', 'bin'); fs.mkdirSync(ob, { recursive: true });
  fs.copyFileSync(path.join(BIN, 'opencode'), path.join(ob, 'opencode')); fs.chmodSync(path.join(ob, 'opencode'), 0o755);
  const d = proj();
  const script = `const O = await import(${JSON.stringify(path.resolve('lib/orchestrator.mjs'))});
    console.log(await O.agentsList());
    console.log(await O.agentRun({ agent: 'opencode', task: 'edit', cwd: ${JSON.stringify(d)}, fallback: false, wait: 20 }));`;
  const PATH = process.env.PATH.split(':').filter(p => p !== BIN && !fs.existsSync(path.join(p, 'opencode'))).join(':');   // hide every real opencode too
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, HOME: home, PATH }, timeout: 60000 });
  assert.match(out, new RegExp(`opencode: installed \\(${ob.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}/opencode\\)`));
  assert.match(out, /\[opencode\] done/);
});

await run('transient network drop: same session is resumed once and the work completes', async () => {
  const d = proj();
  const r = await O.agentRun({ agent: 'cline', task: 'FLAKY job', cwd: d, check: 'test -f finished.txt', wait: 25 });
  assert.match(r, /auto-resumed: job \d+ \[cline\] failed — connection to the model dropped: .*ECONNRESET/);
  assert.match(r, /\(same workspace, task restated\)/); assert.match(r, /\[cline\] done/); assert.match(r, /resumed and finished/);
  assert.doesNotMatch(fs.readFileSync(CALLS, 'utf8'), /cline --id/, 'cline cannot resume headlessly: never pass --id');
  assert.equal(fs.readFileSync(path.join(d, 'finished.txt'), 'utf8'), 'done\n', 'resumed in the same workspace, output copied back');
  assert.equal(O.transientReason('ok\nwrote file'), '');
});

await run('helpers', async () => {
  assert.equal(O.stripAnsi('\x1b[91mred\x1b[0m'), 'red');
  assert.equal(O.stripAnsi('10%\r50%\r100%'), '100%');
  assert.ok(O.downReason('blah\nError: 503 Service Unavailable'));
  assert.equal(O.downReason('all good\nwrote file'), '');
});

fs.rmSync(T, { recursive: true, force: true });
