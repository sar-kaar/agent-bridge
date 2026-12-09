// Orchestrator tests with FAKE worker CLIs on PATH (no real models are called).
// Run: node tests/test_orchestrator.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-orch-test-'));
const BIN = path.join(T, 'bin'); fs.mkdirSync(BIN);
process.env.AGENT_BRIDGE_JOBS_DIR = path.join(T, 'jobs');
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
echo '{"type":"agent_event","event":{"type":"content_start","contentType":"reasoning","reasoning":"Think"}}'
echo '{"type":"agent_event","event":{"type":"content_start","contentType":"reasoning","reasoning":"ing hard"}}'
echo '{"type":"agent_event","event":{"type":"content_end","contentType":"reasoning","reasoning":"Thinking hard"}}'
echo '{"type":"agent_event","event":{"type":"content_start","contentType":"tool","toolName":"read_file","input":{"path":"a.txt"}}}'
echo '{"type":"agent_event","event":{"type":"content_end","contentType":"tool","toolName":"read_file","output":"hello"}}'
echo '{"type":"run_result","text":"The answer is 42."}'`);
sh('clixad', `echo "Sorry, clixad is down due to high demand. Try again later."; exit 0`);

const O = await import('../lib/orchestrator.mjs');
const run = async (name, fn) => { try { await fn(); console.log('PASS', name); } catch (e) { console.log('FAIL', name, '\n', e); process.exitCode = 1; } };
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

await run('helpers', async () => {
  assert.equal(O.stripAnsi('\x1b[91mred\x1b[0m'), 'red');
  assert.equal(O.stripAnsi('10%\r50%\r100%'), '100%');
  assert.ok(O.downReason('blah\nError: 503 Service Unavailable'));
  assert.equal(O.downReason('all good\nwrote file'), '');
});

fs.rmSync(T, { recursive: true, force: true });
