// Offline checks for the superagent router (no network, no workers).
import assert from 'node:assert/strict';
import { _classify as c } from '../lib/superagent.mjs';
const cases = [
  [{ task: 'Is this endpoint vulnerable to IDOR?' }, 'verdict'],
  [{ task: 'Does the regex match unicode?' }, 'verdict'],
  [{ task: 'Explain how OAuth PKCE works' }, 'answer'],
  [{ task: 'Write a script that parses logs', cwd: '/tmp' }, 'code'],
  [{ task: 'anything', cwd: '/tmp', check: 'true' }, 'code'],
  [{ task: 'anything', cwd: '/tmp', files: ['a.js'] }, 'code'],
  [{ task: 'list all endpoints', input: 'big text' }, 'bulk'],
  [{ task: 'classify', items: [1, 2] }, 'bulk'],
  [{ task: 'x', mode: 'pipeline' }, 'pipeline'],
  [{ task: 'Write a function to sort' }, 'answer'],   // no cwd: answer in text
];
for (const [a, want] of cases) assert.equal(c(a), want, JSON.stringify(a));
console.log(`all passed (${cases.length} cases)`);
