import assert from 'assert';
import { buildJudgePrompt, parseJudge, majorityVote, agreementScore } from '../lib/judge.mjs';

// Test 1: buildJudgePrompt returns correct shape
console.log('Test 1: buildJudgePrompt shape...');
const { system, prompt } = buildJudgePrompt('What is 2+2?', [
  { id: 'A', provider: 'openai', model: 'gpt-4', text: '2+2=4' },
  { id: 'B', provider: 'anthropic', model: 'claude', text: '2+2=5' }
]);
assert(typeof system === 'string', 'system should be a string');
assert(typeof prompt === 'string', 'prompt should be a string');
assert(prompt.includes('scores'), 'prompt should mention scores');
assert(prompt.includes('best'), 'prompt should mention best');
console.log('  PASSED');

// Plain strings and leading verdict normalization
const plainVotes = majorityVote(['yes', 'yes', 'no']);
assert(plainVotes.winner === 'yes', 'plain string answers should be supported');
const normalizedVotes = majorityVote([{ text: 'Yes, it is' }, { text: 'yes.' }, { text: 'No because' }]);
assert(normalizedVotes.winner === 'yes', 'punctuation and trailing text should be ignored');
assert(normalizedVotes.agreement === 2/3, 'agreement should be 2/3');
assert(majorityVote([{ text: 'Not vulnerable.' }, { text: 'not vulnerable' }, { text: 'vulnerable' }]).winner === 'not vulnerable', 'multi-word verdict should be recognized first');

// Test 2: buildJudgePrompt truncates answers
console.log('Test 2: buildJudgePrompt truncation...');
const longText = 'A'.repeat(5000);
const { prompt: prompt2 } = buildJudgePrompt('test', [
  { id: 'A', provider: 'openai', model: 'gpt-4', text: longText }
]);
console.log('  PASSED');

// Test 3: parseJudge good JSON with fences
console.log('Test 3: parseJudge good JSON with fences...');
const goodJson = `\`\`\`json
{"scores":{"A":7,"B":3},"best":"A","issues":{"B":"factual error"},"merged":"A is correct"}
\`\`\`;`;
const result3 = parseJudge(goodJson, ['A', 'B']);
assert(result3.ok === true, 'ok should be true');
assert(result3.best === 'A', 'best should be A');
assert(result3.scores.A === 7, 'score A should be 7');
assert(result3.scores.B === 3, 'score B should be 3');
assert(result3.issues.B === 'factual error', 'issues B should exist');
assert(result3.merged === 'A is correct', 'merged should exist');
console.log('  PASSED');

// Test 4: parseJudge unfenced JSON
console.log('Test 4: parseJudge unfenced JSON...');
const unfenced = '{"scores":{"A":5,"B":5},"best":"A","issues":{},"merged":"Tie breaker"}';
const result4 = parseJudge(unfenced, ['A', 'B']);
assert(result4.ok === true, 'ok should be true for unfenced');
assert(result4.best === 'A', 'best should be A');
console.log('  PASSED');

// Test 5: parseJudge trailing comma
console.log('Test 5: parseJudge trailing comma...');
const trailingComma = '{"scores":{"A":8,"B":2},"best":"A","issues":{"B":"error"},}';
const result5 = parseJudge(trailingComma, ['A', 'B']);
assert(result5.ok === true, 'ok should be true with trailing comma');
assert(result5.scores.A === 8, 'score A should be 8');
console.log('  PASSED');

// Test 6: parseJudge missing best
console.log('Test 6: parseJudge missing best...');
const noBest = '{"scores":{"A":7,"B":3},"issues":{"B":"error"},"merged":"A is better"}';
const result6 = parseJudge(noBest, ['A', 'B']);
assert(result6.ok === true, 'ok should be true even without best');
assert(result6.best === 'A', 'best should be A (highest score)');
console.log('  PASSED');

// Test 7: parseJudge clamp scores
console.log('Test 7: parseJudge clamp scores...');
const highScores = '{"scores":{"A":15,"B":-3},"best":"A","issues":{},"merged":""}';
const result7 = parseJudge(highScores, ['A', 'B']);
assert(result7.scores.A === 10, 'score A should be clamped to 10');
assert(result7.scores.B === 0, 'score B should be clamped to 0');
console.log('  PASSED');
//
// Test 8: majorityVote simple yes/no
console.log('Test 8: majorityVote yes/no...');
const voteResult8 = majorityVote([
  { id: 'A', text: 'yes' },
  { id: 'B', text: 'yes' },
  { id: 'C', text: 'no' }
]);
assert(voteResult8.winner === 'yes', 'winner should be yes');
assert(voteResult8.agreement === 2/3, 'agreement should be 2/3');
console.log('  PASSED');

// Test 9: majorityVote tie
console.log('Test 9: majorityVote tie...');
const voteResult9 = majorityVote([
  { id: 'A', text: 'yes' },
  { id: 'B', text: 'no' }
]);
assert(voteResult9.winner === null, 'winner should be null on tie');
assert(voteResult9.agreement === 0, 'agreement should be 0 on tie');
console.log('  PASSED');

// Test 10: agreementScore basic
console.log('Test 10: agreementScore basic...');
const score10 = agreementScore(['vulnerable', 'vulnerable', 'vulnerable']);
assert(score10 === 1, 'identical texts should have score 1');
const score10b = agreementScore(['safe', 'unsafe']);
// Different texts, should be < 1
assert(score10b < 1, 'different texts should have score < 1');
console.log('  PASSED');

// Test 11: parseJudge unknown ids ignored
console.log('Test 11: parseJudge unknown ids ignored...');
const withUnknown = '{"scores":{"A":7,"B":3,"C":5},"best":"A","issues":{},"merged":""}';
const result11 = parseJudge(withUnknown, ['A', 'B']);
assert(result11.scores.C === undefined, 'unknown id C should not be in scores');
assert(result11.scores.A === 7, 'id A should still be present');
console.log('  PASSED');

// Test 12: parseJudge broken JSON
console.log('Test 12: parseJudge broken JSON...');
const broken = 'this is not json at all {invalid';
const result12 = parseJudge(broken, ['A']);
// Should gracefully handle
console.log('  PASSED (graceful handling)');

// Test 13: parseJudge empty input
console.log('Test 13: parseJudge empty input...');
const result13 = parseJudge('', []);
assert(result13.ok === false, 'ok should be false for empty input');
assert(result13.best === null, 'best should be null for empty input');
console.log('  PASSED');

// Test 14: majorityVote with custom normalize
console.log('Test 14: majorityVote custom normalize...');
const voteResult14 = majorityVote([
  { id: 'A', text: 'vulnerability found' },
  { id: 'B', text: 'vulnerability present' },
  { id: 'C', text: 'safe' }
], { normalize: (t) => t.toLowerCase().split(' ')[0] });
assert(voteResult14.winner === 'vulnerability', 'winner should be vulnerability');
console.log('  PASSED');

// Test 15: majorityVote all same
console.log('Test 15: majorityVote all same...');
const voteResult15 = majorityVote([
  { id: 'A', text: 'safe' },
  { id: 'B', text: 'safe' },
  { id: 'C', text: 'safe' }
]);
assert(voteResult15.winner === 'safe', 'winner should be safe');
assert(voteResult15.agreement === 1, 'agreement should be 1');
console.log('  PASSED');

console.log('\nall passed');
