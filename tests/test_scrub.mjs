import assert from 'node:assert/strict';
import { scrub, scrubDeep, hasSecrets } from '../lib/scrub.mjs';

const cases = [
  ['sk-1234567890abcdefghijkl', 'openai_key'],
  ['sk-or-v1-1234567890abcdefghijkl', 'openai_key'],
  ['sk_live_abcdefgh12345678', 'live_key'],
  ['rk_live_abcdefgh12345678', 'live_key'],
  ['nvapi-abcdefghijklmnop', 'nvapi_key'],
  ['gsk_abcdefghijklmnop', 'gsk_key'],
  ['AIza' + 'A'.repeat(30), 'google_api_key'],
  ['AQ.' + 'a'.repeat(32), 'aq_key'],
  ['ghp_' + 'a'.repeat(24), 'github_token'],
  ['gho_' + 'a'.repeat(24), 'github_token'],
  ['github_pat_' + 'a'.repeat(24), 'github_pat'],
  ['hf_' + 'a'.repeat(24), 'huggingface_token'],
  ['xoxb-' + 'a'.repeat(16), 'slack_token'],
  ['glpat-' + 'a'.repeat(24), 'gitlab_token'],
  ['AKIA1234567890ABCDEF', 'aws_access_key'],
  ['eyJhbGci.eyJzdWI.signature', 'jwt'],
  ['Bearer abc.def-ghi', 'bearer'],
  ['Authorization: Basic dXNlcjpwYXNz', 'authorization'],
  ['Cookie: sid=secretvalue', 'cookie'],
  ['Set-Cookie: session=secretvalue', 'cookie'],
  ['-----BEGIN PRIVATE KEY-----abc\nxyz\n-----END PRIVATE KEY-----', 'private_key'],
  ['password=hunter2', 'assignment'],
  ['passwd: hunter2', 'assignment'],
  ['secret=hidden', 'assignment'],
  ['api_key=hidden', 'assignment'],
  ['apikey=hidden', 'assignment'],
  ['token=hidden', 'assignment'],
  ['https://alice:secret@example.test/path', 'url_credentials'],
  ['person@example.test', 'email'],
  ['+1 202-555-0100', 'phone'],
];

for (const [input, kind] of cases) {
  const result = scrub(input);
  assert.ok(result.text.includes(`[REDACTED:${kind}]`), `${input}: expected ${kind}`);
  assert.ok(result.hits.includes(kind), `${input}: missing hit ${kind}`);
}

for (const input of ['ordinary words', 'abcdef1', '1234567890', '1.2.3', 'https://example.test/path']) {
  assert.equal(scrub(input).text, input, `must remain unchanged: ${input}`);
  assert.equal(hasSecrets(input), false);
}
assert.equal(hasSecrets(cases[0][0]), true);
const deep = scrubDeep({ a: ['email person@example.test', { token: 'token=secret' }], n: 3 });
assert.equal(deep.value.a[0], 'email [REDACTED:email]');
assert.equal(deep.value.a[1].token, 'token=[REDACTED:assignment]');
assert.equal(deep.hits.length, 2);

console.log('all passed');
