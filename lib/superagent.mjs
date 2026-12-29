// Superagent layer on top of the orchestrator + LLM router: ONE entry point (`delegate`) that picks the right way to
// get a task done, plus the building blocks it uses: auto-fix loops for code jobs, a judge that merges many model
// answers, majority votes for verdicts, map-reduce for big inputs, and a plan -> code -> review -> fix pipeline.
// Everything that leaves the machine is scrubbed of secrets/PII first (lib/scrub.mjs).
import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { markDown, downReason, _api as J, CODEX_NO_MCP, resolveBin, isSensitivePath, downInfo } from './orchestrator.mjs';
import { complete, fanout, liveProviders, laneReady, laneScore, capacity, recover, limitsStatus, ROUTES, PROVIDERS, KEYFILE, JUDGES, STRONG as STRONG_JUDGE } from './providers.mjs';
import { STATE, writeJson, readJson, isNested } from './state.mjs';
import { scrub } from './scrub.mjs';
import { human } from './limits.mjs';
import { teamTask, trainTask, teamConfig, teamTrace, resumeInfo } from './team.mjs';
import { buildJudgePrompt, parseJudge, majorityVote, agreementScore } from './judge.mjs';
import { estimateTokens, chunkText, chunkItems, buildMapPrompt, buildReducePrompt } from './chunk.mjs';

let seq = 0;
// Finished and running tasks are also written to disk, so a result survives an MCP restart and has an id no other
// agent's process can reuse.
const TASK_DIR = path.join(STATE, 'tasks');
const taskFile = (id) => path.join(TASK_DIR, `${String(id).replace(/[^\w-]/g, '')}.json`);
function saveTask(t) { writeJson(taskFile(t.id), { ...t, pid: process.pid }); }
function pruneTasks(keep = 200) {
  try { const fsn = fs.readdirSync(TASK_DIR).filter(n => n.endsWith('.json')).map(n => ({ n, t: fs.statSync(path.join(TASK_DIR, n)).mtimeMs })).sort((x, y) => y.t - x.t);
    for (const { n } of fsn.slice(keep)) fs.rmSync(path.join(TASK_DIR, n), { force: true }); } catch {}
}
function loadTask(id) {
  const o = readJson(taskFile(id)); if (!o) return null;
  if (o.status === 'running') { let alive = false; try { process.kill(o.pid, 0); alive = true; } catch {}
    if (!alive) { o.status = 'lost'; o.error = 'its background process ended before it finished; start it again (code workers may have finished: see agent_jobs)'; } }
  return o;
}
const nap = (ms) => new Promise(r => setTimeout(r, ms));
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + `… [${s.length - n} more chars]` : s; };

// ---------- outbound privacy ----------
function clean(text, notes) {
  const r = scrub(String(text ?? ''));
  if (r.hits.length) notes.push(`scrubbed before sending: ${[...new Set(r.hits)].join(', ')} (${r.hits.length})`);
  return r.text;
}

// ---------- codex (GPT via the user's own login) as an extra strong lane: voter + first judge ----------
// Pure Q&A: read-only sandbox, empty temp dir, answer taken from --output-last-message.
export function codexAsk(prompt, { timeoutMs = 150000 } = {}) {
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-codex-')); const out = path.join(dir, 'answer.txt');
    const child = spawn(resolveBin('codex') || 'codex', ['exec', ...CODEX_NO_MCP, '--skip-git-repo-check', '--ephemeral', '-s', 'read-only', '-C', dir, '-o', out, scrub(String(prompt)).text], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, AGENT_BRIDGE_NO_ORCHESTRATOR: '1' } });
    let err = ''; child.stderr.on('data', d => { err = (err + d).slice(-8000); });
    const done = (fn, v) => { clearTimeout(timer); try { const t = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : ''; fs.rmSync(dir, { recursive: true, force: true }); fn(v ?? t); } catch (e) { reject(e); } };
    const timer = setTimeout(() => { child.kill('SIGKILL'); done(reject, new Error('codex timed out')); }, timeoutMs);
    child.on('error', (e) => done(reject, e));
    child.on('close', () => { const t = fs.existsSync(out) ? fs.readFileSync(out, 'utf8').trim() : ''; if (t) done(resolve); else { const why = downReason(err); if (why) markDown('codex', why, err); done(reject, new Error(why ? `codex is unavailable: ${why}` : 'codex returned nothing')); } });
  });
}

// ---------- classification ----------
const VERDICT_RE = /^(is|are|does|do|can|should|was|were|will|has|have)\b.*\?\s*$|\b(yes or no|true or false|verdict|vulnerable\?|exploitable\?|safe\?)\b/i;
function classify(a) {
  if (a.mode && a.mode !== 'auto') return a.mode;
  if (!a.check && (a.input || a.inputFile || (Array.isArray(a.items) && a.items.length))) return 'bulk';   // inputFile used to be ignored here, so lanes answered without the text
  if (a.check || (a.files && a.files.length) || /\b(write|create|implement|refactor|fix|add|build|generate)\b.*\b(file|script|function|module|test|code|class|program)\b/i.test(a.task)) return a.cwd ? 'code' : 'answer';
  if (VERDICT_RE.test(String(a.task).trim())) return 'verdict';
  return 'answer';
}

// Which installed agent gets a code job when the caller names none: the least busy one that works. Everything used to go to
// codex, so five jobs at once meant five times the load on one quota.
export const CODERS = ['codex', 'kilo', 'agy', 'opencode'];
export function pickCoder(self = '') {
  const busy = {}; try { for (const n of fs.readdirSync(TASK_DIR)) { if (!n.endsWith('.json') || n.endsWith('-args.json')) continue; const id = n.slice(0, -5); if (id === self) continue; const t = loadTask(id); if (t?.status === 'running' && t.agent) busy[t.agent] = (busy[t.agent] || 0) + 1; } } catch {}
  const up = CODERS.filter(a => resolveBin(a) && !downInfo(a)); return up.sort((x, y) => (busy[x] || 0) - (busy[y] || 0))[0] || 'codex';
}
// Jobs started in the same instant must see each other's choice, so choosing and writing it down happen under a lock.
export async function claimCoder(t) {
  const lock = path.join(STATE, 'pick.lock'); let held = false; fs.mkdirSync(TASK_DIR, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 100 && !held; i++) { try { fs.mkdirSync(lock); held = true; } catch { try { if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.rmdirSync(lock); } catch {} await nap(20 + Math.random() * 30); } }
  try { t.agent = pickCoder(t.id); saveTask(t); } finally { if (held) try { fs.rmdirSync(lock); } catch {} }
}
// ---------- code: worker job with automatic fix rounds ----------
async function codeTask(t, a) {
  const task = clean(a.task, t.notes);
  if (!a._parent) { if (a.agent) t.agent = a.agent; else await claimCoder(t); }
  let job = a._parent ? J.startJob({ message: task, check: a.check }, { parent: J.final(a._parent) })
    : J.startJob({ agent: t.agent, task, cwd: a.cwd, files: a.files || [], check: a.check, timeout: a.timeout, fallback: a.fallback });
  t.jobs.push(job.id); t.status = 'running';
  const rounds = Math.max(0, Math.min(a.fix_rounds ?? 3, 6));
  for (let round = 0; ; round++) {
    while (J.isActive(J.final(job))) await nap(2000);
    const f = J.final(job);
    if (f.id !== job.id && !t.jobs.includes(f.id)) t.jobs.push(f.id);
    if (f.status !== 'check_failed' || round >= rounds) { t.result = { job: J.jobKey(f), agent: f.agent, status: f.status, rounds: round, output: J.render(f, f.status === 'done' ? 1200 : 5000).replace(/\b(id=|job )(\d+)\b(?!-)/g, `$1${process.pid}-$2`) }; t.status = f.status === 'done' ? 'done' : 'failed'; return; }
    const err = clip(f.checkResult?.out || '(no output)', 2500);
    t.notes.push(`round ${round + 1}: check failed on ${f.agent} job ${f.id}; sending the error back`);
    job = J.startJob({ message: clean(`The check \`${f.check || a.check}\` FAILED (exit ${f.checkResult?.code}). Output:\n${err}\nFix the code so the check passes. Do not weaken or delete the check or its tests.`, t.notes), check: f.check || a.check }, { parent: f });
    t.jobs.push(job.id);
  }
}

// ---------- answer: fan out + judge ----------
async function judgeAnswers(t, question, answers, a) {
  const ids = answers.map((_, i) => String.fromCharCode(65 + i));
  const labelled = answers.map((x, i) => ({ id: ids[i], provider: x.provider, model: x.model, text: x.text }));
  const { system, prompt } = buildJudgePrompt(question, labelled, { maxChars: 4000 });
  let j = null, by = null;
  if (a.paid || a._hard) {   // asked for (paid:true) or the verdict lanes disagreed: Claude judges first; fails fast with no credit
    try { const r = await complete({ provider: 'anthropic_claude', model: 'claude-sonnet-5-5', system, prompt, max_tokens: a.judge_tokens || 3000, timeoutMs: 120000 }); const jj = parseJudge(r.text, ids); if (jj.ok) { j = jj; by = `claude/${r.model}`; } }
    catch (e) { t.notes.push(`claude judge skipped: ${clip(e.message, 90)}`); }
  }
  if (!j?.ok && a.codex !== false) {
    try { const txt = await codexAsk(system + '\n\n' + prompt); j = parseJudge(txt, ids); by = 'codex/gpt'; } catch (e) { t.notes.push(`judge codex failed: ${clip(e.message, 100)}`); }
  }
  if (!j?.ok) for (const lane of JUDGES.filter(laneReady)) {   // strongest judge first; on failure / unparseable verdict try the next
    try { const r = await complete({ provider: lane, model: STRONG_JUDGE[lane], system, prompt, max_tokens: a.judge_tokens || 3000, timeoutMs: 150000 }); j = parseJudge(r.text, ids); by = `${r.provider}/${r.model}`; if (j.ok) break; }
    catch (e) { t.notes.push(`judge ${lane} failed: ${clip(e.message, 120)}`); }
  }
  return { judge: by, ...(j || { ok: false }), labelled };
}
const codexLane = (a, q) => a.codex === false || a.tier === 'fast' || downInfo('codex') ? []
  : [{ name: 'codex', promise: codexAsk(q).then(text => ({ provider: 'codex', model: 'gpt (codex login)', ok: true, text })) }];
async function answerTask(t, a) {
  const q = clean(a.task, t.notes), system = a.system ? clean(a.system, t.notes) : undefined;
  const f = await fanout({ prompt: q, system, n: a.n || 6, max_tokens: a.max_tokens || 1500, timeoutMs: a.timeoutMs || 90000, tier: a.tier === 'fast' ? undefined : 'strong', includePaid: !!a.paid,
    extra: codexLane(a, (system ? system + '\n\n' : '') + q), enough: (ok, total) => ok.length >= Math.max(2, Math.ceil(total * 0.6)), graceMs: 8000 });
  const ok = f.results.filter(r => r.ok && r.text?.trim());
  t.lanes = f.results.map(r => `${r.provider}:${r.ok ? 'ok' : r.skipped ? 'not needed' : 'fail'}`);
  if (!ok.length) throw new Error('no lane answered: ' + f.results.map(r => `${r.provider}: ${r.error}`).join('; '));
  if (ok.length === 1 || a.judge === false) { t.result = { answers: ok.map(r => ({ provider: r.provider, text: r.text })) }; return; }
  const j = await judgeAnswers(t, q, ok, a);
  const best = (j.ok && (j.merged || j.labelled.find(x => x.id === j.best)?.text)) || ok.slice().sort((x, y) => (j.scores?.[j.labelled.find(l => l.provider === y.provider)?.id] || 0) - (j.scores?.[j.labelled.find(l => l.provider === x.provider)?.id] || 0))[0].text;
  t.result = { answer: best, judge: j.judge, judged: j.ok, scores: j.scores, best: j.best ? `${j.best} (${j.labelled.find(x => x.id === j.best)?.provider})` : null, issues: j.issues,
    agreement: +agreementScore(ok.map(r => r.text)).toFixed(2), lanes: j.labelled.map(x => `${x.id}=${x.provider}`) };
}

// ---------- verdict: vote, judge only if lanes disagree ----------
async function verdictTask(t, a) {
  const q = clean(a.task, t.notes) + '\n\nStart your reply with a one-word verdict (yes / no) on the first line, then a short justification.';
  // stop as soon as the lanes still running cannot change a clear majority
  const f = await fanout({ prompt: q, n: a.n || 7, max_tokens: a.max_tokens || 600, timeoutMs: a.timeoutMs || 90000, tier: a.tier === 'fast' ? undefined : 'strong', includePaid: !!a.paid,
    extra: codexLane(a, q), enough: (ok, total) => ok.length >= Math.min(3, total) && Math.max(...Object.values(majorityVote(ok.map(r => r.text)).counts)) / total >= 0.6 && majorityVote(ok.map(r => r.text)).agreement >= 0.75 });
  const ok = f.results.filter(r => r.ok && r.text?.trim());
  if (!ok.length) throw new Error('no lane answered: ' + f.results.map(r => `${r.provider}: ${r.error}`).join('; '));
  const v = majorityVote(ok.map(r => r.text));
  t.result = { verdict: v.winner, agreement: +(v.agreement || 0).toFixed(2), counts: v.counts, lanes: ok.map(r => r.provider) };
  if (!v.winner || v.agreement < 0.7) {
    const j = await judgeAnswers(t, q, ok, { ...a, _hard: true });
    t.result.judge = j.judge; t.result.judged_answer = j.ok ? (j.merged || null) : null; t.result.note = 'lanes disagreed, so a judge reviewed all answers: verify this one yourself';
  }
}

// Try lanes one after another, but do not sit behind a slow one: after hedgeMs the next lane starts too and the first
// answer wins. A lane that fails hands over at once. Resolves to null when all fail.
export function hedged(lanes, call, hedgeMs = 15000) {
  return new Promise(resolve => {
    let next = 0, open = 0, done = false, timer = null;
    const start = () => {
      clearTimeout(timer); if (done) return;
      if (next >= lanes.length) { if (!open) { done = true; resolve(null); } return; }
      const lane = lanes[next++]; open++;
      Promise.resolve().then(() => call(lane)).then(v => { open--; if (!done) { done = true; clearTimeout(timer); resolve(v); } }, () => { open--; start(); });
      timer = setTimeout(start, hedgeMs);
    };
    start();
  });
}

// Lanes for one part: idle ones first; among those, lanes with a strong model before small fast ones, then best score.
export const pickLanes = (live, busy, n = 5) => live.map((l, i) => ({ l, i, b: busy[l] || 0, weak: l in STRONG_JUDGE ? 0 : 1 }))
  .sort((x, y) => (x.b + x.weak * 2) - (y.b + y.weak * 2) || x.i - y.i).slice(0, n).map(x => x.l);

// ---------- bulk: map-reduce over every live lane ----------
async function bulkTask(t, a) {
  const instr = clean(a.task, t.notes);
  if (a.inputFile) {
    const real = fs.realpathSync(String(a.inputFile).replace(/^~(?=\/)/, os.homedir()));
    if (isSensitivePath(real) || real === path.resolve(KEYFILE)) throw new Error(`refusing to send ${real} to external models: it looks like credentials or private session data. Process it yourself.`);
    a = { ...a, inputFile: real };
  }
  const lanes0 = liveProviders(); if (!lanes0.length) throw new Error('no live LLM lane');
  // bigger parts for bigger inputs: fewer requests, so the free per-minute limits last (6000 tokens still fits every lane)
  const raw = a.items ? null : clean(a.input ?? (a.inputFile ? fs.readFileSync(a.inputFile, 'utf8') : ''), t.notes);
  const size = a.chunkTokens || (raw ? Math.min(6000, Math.max(3000, Math.ceil(raw.length / 4 / (lanes0.length * 2)))) : 3000);
  const chunks = a.items ? chunkItems(a.items, { maxTokens: size }).map((b, i) => ({ index: i, text: clean(JSON.stringify(b, null, 1), t.notes) })) : chunkText(raw, { maxTokens: size });
  if (!chunks.length) throw new Error('nothing to process: give input (text), inputFile or items');
  const out = new Array(chunks.length); const conc = Math.min(a.concurrency || lanes0.length, 16); let next = 0; const busy = {};
  t.progress = `0/${chunks.length}`;
  const ask = (prompt) => async (p) => { busy[p] = (busy[p] || 0) + 1;
    try { const r = await complete({ provider: p, model: STRONG_JUDGE[p] || undefined, prompt, max_tokens: a.max_tokens || 4000, timeoutMs: 90000 }); return { lane: p, text: r.text, cut: r.cut }; } finally { busy[p]--; } };
  async function worker() {
    while (next < chunks.length) {
      const i = next++; const prompt = buildMapPrompt(instr, chunks[i], i, chunks.length);
      // free lanes hit per-minute limits: when all are cooling down, wait for them instead of dropping the part
      for (let round = 0; round < 10 && !out[i]; round++) {
        const order = pickLanes(liveProviders(), busy);
        if (order.length) { const first = order[0]; busy[first] = (busy[first] || 0) + 1;   // reserve now: all workers choose in the same instant
          try { out[i] = await hedged(order, ask(prompt), a.hedgeMs || 15000); } finally { busy[first]--; } }
        if (!out[i]) await nap(12000);
      }
      if (!out[i]) out[i] = { lane: null, text: `[part ${i + 1} failed on every lane]` };
      t.progress = `${out.filter(Boolean).length}/${chunks.length}`;
    }
  }
  await Promise.all(Array.from({ length: conc }, worker));
  const failed = out.filter(o => !o.lane).length;
  if (failed === chunks.length) throw new Error('every part failed on every lane; see lane_stats / llm_health');
  if (failed) t.notes.push(`INCOMPLETE: ${failed} of ${chunks.length} parts were not processed (${out.map((o, i) => o.lane ? null : i + 1).filter(Boolean).slice(0, 20).join(', ')}); redo those before relying on the answer`);
  const cut = out.map((o, i) => o.cut ? i + 1 : 0).filter(Boolean);
  if (cut.length) t.notes.push(`parts ${cut.join(', ')} hit the length limit and may miss their last items: raise max_tokens or lower chunkTokens`);
  const partials = out.map(o => o.text).filter(x => !/^\W*NONE\W*$/i.test(x));
  let final = partials.join('\n\n');
  // A model merge can only write a few thousand tokens. For longer results it silently dropped content, so those are
  // joined in order instead, complete, and the caller condenses them if needed. merge:true forces the model merge.
  const long = estimateTokens(final) > 2500;
  if (long && a.merge !== true && partials.length > 1) t.notes.push('parts are joined in source order, not merged by a model (too long to merge without losing content); neighbouring parts overlap slightly');
  if (partials.length > 1 && a.merge !== false && a.reduce !== false && (!long || a.merge === true)) {
    t.stage = 'merging';
    // reduce in rounds so the merge prompt itself stays small
    let level = partials;
    const merge = async (g) => { const prompt = buildReducePrompt(instr, g);
      const lanes = [...new Set([...ROUTES.long_context, ...ROUTES.deep_reasoning, ...liveProviders()])].filter(n => laneReady(n) && !PROVIDERS[n].paid).sort((x, y) => laneScore(y) - laneScore(x)).slice(0, 6);
      const r = await hedged(lanes, p => complete({ provider: p, prompt, max_tokens: a.reduce_tokens || 4000, timeoutMs: 90000 }), 20000);
      if (r) return r.text;
      t.notes.push('a merge step failed on every lane; those partial results are joined unmerged'); return g.join('\n\n'); };
    while (level.length > 1) {
      const groups = []; for (let i = 0; i < level.length; i += 8) groups.push(level.slice(i, i + 8));
      level = await Promise.all(groups.map(async g => g.length === 1 ? g[0] : merge(g)));
    }
    final = level[0]; t.stage = 'finished';
  }
  t.result = { answer: final, parts: chunks.length, failed_parts: failed, lanes_used: [...new Set(out.map(o => o.lane).filter(Boolean))] };
}

// ---------- pipeline: plan -> code (auto-fix) -> review -> fix ----------
async function pipelineTask(t, a) {
  t.stage = 'plan';
  const goal = clean(a.task, t.notes);
  const plan = await complete({ task: 'deep_reasoning', tier: 'strong', max_tokens: 2000, timeoutMs: 120000,
    prompt: `Write a short, concrete implementation plan (numbered steps, files to touch, edge cases, how to test) for this goal. No code.\n\nGOAL:\n${goal}\n\nFiles available: ${(a.files || []).join(', ') || '(none)'}\nAcceptance check command: ${a.check || '(none)'}` });
  t.plan = plan.text;
  t.stage = 'code';
  await codeTask(t, { ...a, task: `${a.task}\n\nFollow this plan:\n${plan.text}` });
  if (t.status !== 'done' || a.review === false) return;
  t.status = 'running';   // codeTask marks the task done; the pipeline is not finished until review/fix are
  t.stage = 'review';
  const job = J.getJob(t.result.job);
  const changed = (job.changes || job.applied || []).map(c => c.rel).filter(Boolean).slice(0, 12);
  const src = changed.map(rel => { try { return `--- ${rel}\n${clip(fs.readFileSync(path.join(job.ws?.work ?? job.cwd ?? a.cwd, rel), 'utf8'), 6000)}`; } catch { return ''; } }).join('\n');
  if (!src.trim()) { t.status = 'done'; t.notes.push('review skipped: no changed files found'); return; }
  const rv = await fanout({ prompt: clean(`Review this code against the goal. List only REAL bugs or missing requirements as "- file:line: problem". If it is correct, reply exactly LGTM.\n\nGOAL:\n${goal}\n\n${src}`, t.notes), n: a.reviewers || 4, max_tokens: 1200, timeoutMs: 90000, tier: 'strong' });
  const reviews = rv.results.filter(r => r.ok).map(r => ({ provider: r.provider, text: r.text }));
  t.reviews_raw = reviews.length; t.reviews = reviews.map(r => `${r.provider}: ${clip(r.text, 600)}`);
  const issues = reviews.filter(r => !/^\s*(LGTM|OK|no (real )?(bugs?|issues))\b/i.test(r.text));
  if (reviews.length && issues.length && issues.length >= Math.ceil(reviews.length / 2) && (a.review_fix ?? true)) {
    t.stage = 'fix';
    const msg = `Reviewers raised these points. Fix the ones that are real bugs; ignore false alarms. Keep the check passing.\n${issues.map(r => clip(r.text, 1200)).join('\n---\n')}`;
    await codeTask(t, { ...a, task: msg, _parent: job });
    t.stage = 'finished'; return;   // codeTask set done/failed from the fix round's check
  }
  t.stage = 'finished'; t.status = 'done';
}

// ---------- task runner ----------
// Each task runs in its own detached process (lib/runner.mjs). It used to run inside the calling agent's MCP server, so a
// long job died the moment that agent finished its turn. State goes through the task file, which any agent can read.
const LIMIT_MS = 45 * 60000;
function startTask(kind, a) {
  const id = `s${process.pid}-${++seq}`; if (seq === 1) pruneTasks();
  const t = { id, kind, task: clip(clean(a.task, []), 200), status: 'running', started: Date.now(), notes: [], jobs: [] };
  writeJson(taskFile(id + '-args'), { kind, a });
  const child = spawn(process.execPath, [new URL('./runner.mjs', import.meta.url).pathname, id], { detached: true, stdio: 'ignore', cwd: process.cwd(), env: process.env });
  child.on('error', () => {}); child.unref();
  writeJson(taskFile(id), { ...t, pid: child.pid });
  return id;
}
export async function runTask(id) {
  const f = taskFile(id + '-args'), { kind, a } = readJson(f, {}); fs.rmSync(f, { force: true });
  if (!RUN[kind]) return;
  const t = { id, kind, task: clip(clean(a.task, []), 200), status: 'running', started: Date.now(), notes: [], jobs: [] };
  saveTask(t); const tick = setInterval(() => { if (t.status === 'running') saveTask(t); }, 1000);
  const limit = setTimeout(() => { t.status = 'failed'; t.error = 'stopped after 45 minutes'; t.ended = Date.now(); saveTask(t); process.exit(1); }, LIMIT_MS);
  recover().catch(() => {});
  const giveUp = Date.now() + Math.max(0, Math.min(a.max_wait_min ?? 30, 40)) * 60000;
  for (;;) {
    try { await RUN[kind](t, a); if (t.status === 'running') t.status = 'done'; break; }
    catch (e) {   // nothing left to work with: wait for the first lane to return instead of failing, if that is soon enough
      const c = capacity(); if (c.ready.length || !c.next || kind === 'code') { t.status = 'failed'; t.error = String(e.message || e); break; }
      if (c.next > giveUp) { t.status = 'failed'; t.error = `every lane is at its limit; the first one returns in ${human(c.next - Date.now())}.${kind === 'team' ? ` The run is saved: continue with team_run resume=${a.resume || id}` : ' Try again then.'}`; break; }
      t.stage = `waiting for a lane, about ${human(c.next - Date.now())}`; t.notes.push('all lanes were at their limit: waited'); await nap(Math.max(5000, c.next - Date.now() + 1000)); await recover().catch(() => {}); if (kind === 'team') a = { ...a, resume: a.resume || id };
    }
  }
  clearInterval(tick); clearTimeout(limit); t.ended = Date.now(); saveTask(t);
}
export async function delegateStop(id, stopJob) {
  const t = loadTask(id); if (!t) throw new Error(`no delegate task "${id}"`);
  if (t.status !== 'running') return `task ${id} is already ${t.status}`;
  try { process.kill(t.pid, 'SIGKILL'); } catch {}
  for (const j of t.jobs) { try { stopJob({ id: /-/.test(j) ? j : `${t.pid}-${j}` }); } catch {} }
  const { pid, ...o } = t; writeJson(taskFile(id), { ...o, pid, status: 'stopped', ended: Date.now() });
  return `stopped task ${id}`;
}
function view(t) {
  const o = { id: t.id, kind: t.kind, status: t.status, secs: Math.round(((t.ended || Date.now()) - t.started) / 1000) };
  for (const k of ['stage', 'progress', 'error', 'lanes', 'plan', 'reviews', 'result']) if (t[k] !== undefined) o[k] = k === 'plan' ? clip(t[k], 1500) : t[k];
  if (t.jobs.length) o.jobs = t.jobs.map(j => /-/.test(j) ? j : `${t.pid}-${j}`);
  if (t.notes.length) o.notes = t.notes;
  if (t.status === 'running') o.next = `still running in the background: call delegate_result id=${t.id}. Do not end your turn before you have the result, unless you tell the user this id.`;
  return o;
}
async function waitTask(id, secs) {
  const end = Date.now() + secs * 1000; let t = loadTask(id);
  while (t?.status === 'running' && Date.now() < end) { await nap(300); t = loadTask(id); }
  return t;
}

const RUN = { code: codeTask, answer: answerTask, verdict: verdictTask, bulk: bulkTask, pipeline: pipelineTask,
  team: async (t, a) => { if (await teamTask(t, a, codexAsk)) startTask('train', { task: 'learn from recent team runs' }); }, train: (t, a) => trainTask(t, a, codexAsk) };
export async function delegate(a = {}) {
  if (isNested()) throw new Error('you are a worker started by the orchestrator: do the task yourself, do not delegate it again.');
  if (a.resume && a.mode === 'team') a = { ...resumeInfo(a.resume), ...a };
  if (!a.task || !String(a.task).trim()) throw new Error('task is required');
  const kind = classify(a);
  if (!RUN[kind]) throw new Error(`unknown mode "${kind}"`);
  if ((kind === 'code' || kind === 'pipeline') && !a.cwd) throw new Error(`${kind} work needs cwd (the project folder the output goes to)`);
  return view(await waitTask(startTask(kind, a), Math.max(0, Math.min(a.wait ?? 45, 50))));
}
export async function delegateResult(a = {}) {
  const known = (id) => fs.existsSync(taskFile(id)); let id = String(a.id);
  if (!known(id) && known(`s${process.pid}-${id.replace(/^s/, '')}`)) id = `s${process.pid}-${id.replace(/^s/, '')}`;   // short form "s1"
  if (!known(id)) throw new Error(`no delegate task "${a.id}"`);
  return view(await waitTask(id, Math.max(0, Math.min(a.wait ?? 45, 50))));
}
export const pipeline = (a = {}) => delegate({ ...a, mode: 'pipeline' });
export const llmJudge = (a = {}) => delegate({ ...a, mode: 'answer', judge: true });
export const llmMap = (a = {}) => delegate({ ...a, mode: 'bulk' });
export const teamRun = (a = {}) => delegate({ ...a, mode: 'team' });
export const teamConfigTool = (a = {}) => a.train ? delegate({ mode: 'train', task: 'learn from recent team runs', wait: a.wait }) : teamConfig(a);
export const SUPER_TOOLS = { team_run: teamRun, team_config: teamConfigTool, team_trace: teamTrace, limits_status: () => limitsStatus(), delegate, delegate_result: delegateResult, pipeline, llm_judge: llmJudge, llm_map: llmMap };
export const _classify = classify;
