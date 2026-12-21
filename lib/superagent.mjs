// Superagent layer on top of the orchestrator + LLM router: ONE entry point (`delegate`) that picks the right way to
// get a task done, plus the building blocks it uses: auto-fix loops for code jobs, a judge that merges many model
// answers, majority votes for verdicts, map-reduce for big inputs, and a plan -> code -> review -> fix pipeline.
// Everything that leaves the machine is scrubbed of secrets/PII first (lib/scrub.mjs).
import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { _api as J } from './orchestrator.mjs';
import { complete, fanout, liveProviders, JUDGES, STRONG as STRONG_JUDGE } from './providers.mjs';
import { scrub } from './scrub.mjs';
import { buildJudgePrompt, parseJudge, majorityVote, agreementScore } from './judge.mjs';
import { chunkText, chunkItems, buildMapPrompt, buildReducePrompt, planBatches } from './chunk.mjs';

const TASKS = new Map(); let seq = 0;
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
    const child = spawn('codex', ['exec', '--skip-git-repo-check', '--ephemeral', '-s', 'read-only', '-C', dir, '-o', out, scrub(String(prompt)).text], { stdio: ['ignore', 'ignore', 'ignore'] });
    const done = (fn, v) => { clearTimeout(timer); try { const t = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : ''; fs.rmSync(dir, { recursive: true, force: true }); fn(v ?? t); } catch (e) { reject(e); } };
    const timer = setTimeout(() => { child.kill('SIGKILL'); done(reject, new Error('codex timed out')); }, timeoutMs);
    child.on('error', (e) => done(reject, e));
    child.on('close', () => { const t = fs.existsSync(out) ? fs.readFileSync(out, 'utf8').trim() : ''; t ? done(resolve) : done(reject, new Error('codex returned nothing')); });
  });
}

// ---------- classification ----------
const VERDICT_RE = /^(is|are|does|do|can|should|was|were|will|has|have)\b.*\?\s*$|\b(yes or no|true or false|verdict|vulnerable\?|exploitable\?|safe\?)\b/i;
function classify(a) {
  if (a.mode && a.mode !== 'auto') return a.mode;
  if (a.check || (a.files && a.files.length) || /\b(write|create|implement|refactor|fix|add|build|generate)\b.*\b(file|script|function|module|test|code|class|program)\b/i.test(a.task)) return a.cwd ? 'code' : 'answer';
  if (a.input || (Array.isArray(a.items) && a.items.length)) return 'bulk';
  if (VERDICT_RE.test(String(a.task).trim())) return 'verdict';
  return 'answer';
}

// ---------- code: worker job with automatic fix rounds ----------
async function codeTask(t, a) {
  const task = clean(a.task, t.notes);
  let job = a._parent ? J.startJob({ message: task, check: a.check }, { parent: J.final(a._parent) })
    : J.startJob({ agent: a.agent || 'codex', task, cwd: a.cwd, files: a.files || [], check: a.check, timeout: a.timeout, fallback: a.fallback });
  t.jobs.push(job.id); t.status = 'running';
  const rounds = Math.max(0, Math.min(a.fix_rounds ?? 3, 6));
  for (let round = 0; ; round++) {
    while (J.isActive(J.final(job))) await nap(2000);
    const f = J.final(job);
    if (f.id !== job.id && !t.jobs.includes(f.id)) t.jobs.push(f.id);
    if (f.status !== 'check_failed' || round >= rounds) { t.result = { job: f.id, agent: f.agent, status: f.status, rounds: round, output: J.render(f, 6000) }; t.status = f.status === 'done' ? 'done' : 'failed'; return; }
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
  if (!j?.ok) for (const lane of JUDGES) {   // strongest judge first; on failure / unparseable verdict try the next
    try { const r = await complete({ provider: lane, model: STRONG_JUDGE[lane], system, prompt, max_tokens: a.judge_tokens || 3000, timeoutMs: 150000 }); j = parseJudge(r.text, ids); by = `${r.provider}/${r.model}`; if (j.ok) break; }
    catch (e) { t.notes.push(`judge ${lane} failed: ${clip(e.message, 120)}`); }
  }
  return { judge: by, ...(j || { ok: false }), labelled };
}
async function answerTask(t, a) {
  const q = clean(a.task, t.notes), system = a.system ? clean(a.system, t.notes) : undefined;
  const [f0, cx] = await Promise.all([fanout({ prompt: q, system, n: a.n || 6, max_tokens: a.max_tokens || 1500, timeoutMs: a.timeoutMs || 90000, tier: a.tier === 'fast' ? undefined : 'strong', includePaid: !!a.paid }), a.codex === false || a.tier === 'fast' ? null : codexAsk((system ? system + '\n\n' : '') + q).catch(e => { t.notes.push(`codex lane skipped: ${clip(e.message, 80)}`); return null; })]);
  const f = f0; if (cx) { f.results.push({ provider: 'codex', model: 'gpt (codex login)', ok: true, text: cx }); }
  const ok = f.results.filter(r => r.ok && r.text?.trim());
  t.lanes = f.results.map(r => `${r.provider}:${r.ok ? 'ok' : 'fail'}`);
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
  const [f0, cx] = await Promise.all([fanout({ prompt: q, n: a.n || 7, max_tokens: a.max_tokens || 600, timeoutMs: a.timeoutMs || 90000, tier: a.tier === 'fast' ? undefined : 'strong', includePaid: !!a.paid }), a.codex === false || a.tier === 'fast' ? null : codexAsk(q).catch(e => { t.notes.push(`codex lane skipped: ${clip(e.message, 80)}`); return null; })]);
  const f = f0; if (cx) { f.results.push({ provider: 'codex', model: 'gpt (codex login)', ok: true, text: cx }); }
  const ok = f.results.filter(r => r.ok && r.text?.trim());
  if (!ok.length) throw new Error('no lane answered');
  const v = majorityVote(ok.map(r => r.text));
  t.result = { verdict: v.winner, agreement: +(v.agreement || 0).toFixed(2), counts: v.counts, lanes: ok.map(r => r.provider) };
  if (!v.winner || v.agreement < 0.7) {
    const j = await judgeAnswers(t, q, ok, { ...a, _hard: true });
    t.result.judge = j.judge; t.result.judged_answer = j.ok ? (j.merged || null) : null; t.result.note = 'lanes disagreed, so a judge reviewed all answers: verify this one yourself';
  }
}

// ---------- bulk: map-reduce over every live lane ----------
async function bulkTask(t, a) {
  const instr = clean(a.task, t.notes);
  const chunks = a.items ? chunkItems(a.items, { maxTokens: a.chunkTokens || 3000 }).map((b, i) => ({ index: i, text: clean(JSON.stringify(b, null, 1), t.notes) }))
    : chunkText(clean(a.input ?? (a.inputFile ? fs.readFileSync(a.inputFile, 'utf8') : ''), t.notes), { maxTokens: a.chunkTokens || 3000 });
  if (!chunks.length) throw new Error('nothing to process: give input (text), inputFile or items');
  const lanes = liveProviders(); if (!lanes.length) throw new Error('no live LLM lane');
  const plan = planBatches(chunks.length, lanes);
  const out = new Array(chunks.length); const conc = Math.min(a.concurrency || lanes.length, 16); let next = 0;
  t.progress = `0/${chunks.length}`;
  async function worker() {
    while (next < chunks.length) {
      const i = next++; const prompt = buildMapPrompt(instr, chunks[i], i, chunks.length);
      const order = [plan[i], ...lanes.filter(l => l !== plan[i])].slice(0, 4);
      for (const p of order) {
        try { const r = await complete({ provider: p, prompt, max_tokens: a.max_tokens || 1500, timeoutMs: 90000 }); out[i] = { lane: p, text: r.text }; break; }
        catch (e) { /* next lane */ }
      }
      if (!out[i]) out[i] = { lane: null, text: `[part ${i + 1} failed on every lane]` };
      t.progress = `${out.filter(Boolean).length}/${chunks.length}`;
    }
  }
  await Promise.all(Array.from({ length: conc }, worker));
  const partials = out.map(o => o.text);
  let final = partials.join('\n\n');
  if (partials.length > 1 && a.reduce !== false) {
    // reduce in rounds so the merge prompt itself stays small
    let level = partials;
    while (level.length > 1) {
      const groups = []; for (let i = 0; i < level.length; i += 8) groups.push(level.slice(i, i + 8));
      level = await Promise.all(groups.map(async g => g.length === 1 ? g[0] : (await complete({ task: 'long_context', prompt: buildReducePrompt(instr, g), max_tokens: a.reduce_tokens || 3000, timeoutMs: 120000 })).text));
    }
    final = level[0];
  }
  t.result = { answer: final, parts: chunks.length, failed_parts: out.filter(o => !o.lane).length, lanes_used: [...new Set(out.map(o => o.lane).filter(Boolean))] };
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
function startTask(kind, a, fn) {
  const id = 's' + (++seq);
  const t = { id, kind, task: clip(a.task, 200), status: 'running', started: Date.now(), notes: [], jobs: [] };
  TASKS.set(id, t);
  t.promise = fn(t, a).then(() => { if (t.status === 'running') t.status = 'done'; }, (e) => { t.status = 'failed'; t.error = String(e.message || e); }).finally(() => { t.ended = Date.now(); });
  return t;
}
function view(t) {
  const o = { id: t.id, kind: t.kind, status: t.status, secs: Math.round(((t.ended || Date.now()) - t.started) / 1000) };
  for (const k of ['stage', 'progress', 'error', 'lanes', 'plan', 'reviews', 'result']) if (t[k] !== undefined) o[k] = k === 'plan' ? clip(t[k], 1500) : t[k];
  if (t.jobs.length) o.jobs = t.jobs;
  if (t.notes.length) o.notes = t.notes;
  if (t.status === 'running') o.next = `still running: call delegate_result id=${t.id}`;
  return o;
}
async function waitTask(t, secs) { const end = Date.now() + secs * 1000; while (t.status === 'running' && Date.now() < end) await nap(500); }

const RUN = { code: codeTask, answer: answerTask, verdict: verdictTask, bulk: bulkTask, pipeline: pipelineTask };
export async function delegate(a = {}) {
  if (!a.task || !String(a.task).trim()) throw new Error('task is required');
  const kind = classify(a);
  if ((kind === 'code' || kind === 'pipeline') && !a.cwd) throw new Error(`${kind} work needs cwd (the project folder the output goes to)`);
  const t = startTask(kind, a, RUN[kind]);
  await waitTask(t, Math.max(0, Math.min(a.wait ?? 45, 50)));
  return view(t);
}
export async function delegateResult(a = {}) {
  const t = TASKS.get(String(a.id)); if (!t) throw new Error(`no delegate task "${a.id}" (have: ${[...TASKS.keys()].join(', ') || 'none'})`);
  await waitTask(t, Math.max(0, Math.min(a.wait ?? 45, 50)));
  return view(t);
}
export const pipeline = (a = {}) => delegate({ ...a, mode: 'pipeline' });
export const llmJudge = (a = {}) => delegate({ ...a, mode: 'answer', judge: true });
export const llmMap = (a = {}) => delegate({ ...a, mode: 'bulk' });
export const SUPER_TOOLS = { delegate, delegate_result: delegateResult, pipeline, llm_judge: llmJudge, llm_map: llmMap };
export const _classify = classify;
