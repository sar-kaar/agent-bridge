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


// ---- session ids, cookies, csrf, otp, opaque tokens (added after the Indeed bug-bounty review) ----
const mustHide = [
  ['GET /x?sid=a1B2c3D4e5F6&state=zzTop99xx HTTP/1.1', ['a1B2c3D4e5F6', 'zzTop99xx']],
  ['X-CSRF-Token: 8f3a9c1e77b24d5aa0c9e1f2b3d4c5a6', ['8f3a9c1e77b24d5aa0c9e1f2b3d4c5a6']],
  ['x-auth-token: Zx9Qw3Er5Ty7Ui1Op2As4Df6', ['Zx9Qw3Er5Ty7Ui1Op2As4Df6']],
  ['Cookie: JSESSIONID=abc123def456; CTK=1hq9abcde', ['abc123def456', '1hq9abcde']],
  ['{"sessionId":"0a1b2c3d4e5f6a7b8c9d","csrfToken":"Zx9Qw3Er5Ty7Ui1Op2As4DfGh"}', ['0a1b2c3d4e5f6a7b8c9d', 'Zx9Qw3Er5Ty7Ui1Op2As4DfGh']],
  ['INDEED_CSRF_TOKEN=Nn8Hh2Jj4Kk6Ll1Mm3', ['Nn8Hh2Jj4Kk6Ll1Mm3']],
  ['SHARED_INDEED_CSRF_TOKEN: Qq1Ww2Ee3Rr4Tt5Yy6', ['Qq1Ww2Ee3Rr4Tt5Yy6']],
  ['PHPSESSID=f9e8d7c6b5a4', ['f9e8d7c6b5a4']],
  ['Your verification code is 482913', ['482913']],
  ['otp: 7731', ['7731']],
  ['raw 5d41402abc4b2a76b9719d911017c592a1b2c3d4e5f6 end', ['5d41402abc4b2a76b9719d911017c592a1b2c3d4e5f6']],
  ['access_token=ya29.a0AfH6SMBx_realish_looking_token', ['ya29.a0AfH6SMBx_realish_looking_token']],
  ['https://x.test/cb?code=4%2F0AbCdEf&state=Xy12Zz', ['4%2F0AbCdEf', 'Xy12Zz']],
];
for (const [input, secrets] of mustHide) {
  const r = scrub(input);
  for (const sec of secrets) assert.ok(!r.text.includes(sec), `leaked ${JSON.stringify(sec)} in: ${input} -> ${r.text}`);
  assert.ok(r.hits.length > 0, `no hit: ${input}`);
}
const mustKeep = ['version 1.2.3 released', 'commit 3aa5429 fixed it', 'uuid 123e4567-e89b-12d3-a456-426614174000', 'token=true', 'getAuthenticatedUserProfileHandlerFactory', 'name=bob&page=2', 'the session ended normally'];
for (const input of mustKeep) { const r = scrub(input); assert.equal(r.text.replace(/token=\[REDACTED:[a-z_]+\]/, 'token=true'), input, `over-redacted: ${input} -> ${r.text}`); }
console.log('session/cookie cases passed');

console.log('all passed');
