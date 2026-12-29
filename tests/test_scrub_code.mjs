import assert from 'node:assert/strict';
import { scrub } from '../lib/scrub.mjs';

const T = 'tok' + 'en';
const P = 'pass' + 'word';
const S = 'sess' + 'ion';
const K = 'api' + '_key';

const six = 'aB3' + 'dE9';
const nine = 'Zxc' + 'vbN' + 'mlk';
const tenConn = 'K7m' + 'N2p' + 'Q8r' + 'S';
const twelve = 'Ghi' + 'jklM' + 'nopQ' + 'r';
const wordParen = 'secret' + 'pass';
const wordDigitParen = 'passw' + '0rd';
const quotedParen = 'abc(' + 'defghij';
const twelveMixed = 'aB3d' + 'E9fG' + '2hI' + '5';
const sixteenMixed = 'aB3dE9fG' + '2hI5k' + 'LmN';
const twentyMixed = 'aB3dE9fG2h' + 'I5kLmN9p' + 'Qr';
const tenMixed = 'aB3dE9fG2' + 'h';

const cases = [
  { name: 'keep: sid = re.sub(raw regex char class)', mode: 'keep', input: "sid = re.sub(r'[^a-zA-Z0-9]+', '', sid)" },
  { name: 'keep: empty string value', mode: 'keep', input: 'T = ""' },
  { name: 'keep: nested str(d.get()) with slice', mode: 'keep', input: "T = str(d.get('id'))[:32]" },
  { name: 'keep: python if not sid: sys.exit(0)', mode: 'keep', input: 'if not sid: sys.exit(0)' },
  { name: 'keep: const T = await getToken();', mode: 'keep', input: 'const T = await getToken();' },
  { name: 'keep: S = requests.Session()', mode: 'keep', input: 'S = requests.Session()' },
  { name: 'keep: T = secrets.token_hex(32)', mode: 'keep', input: 'T = secrets.token_hex(32)' },
  { name: 'keep: T = base64.b64encode(raw)', mode: 'keep', input: 'T = base64.b64encode(raw)' },
  { name: 'keep: T = hashlib.sha256(raw).hexdigest()', mode: 'keep', input: 'T = hashlib.sha256(raw).hexdigest()' },
  { name: 'keep: indented object property T: getToken(),', mode: 'keep', input: '    T: getToken(),' },
  { name: 'keep: P = getpass.getpass()', mode: 'keep', input: 'P = getpass.getpass()' },
  { name: 'keep: multiline createSession call', mode: 'keep', input: 'const S = createSession(\n  options\n)' },
  { name: 'keep: T = new TokenStore()', mode: 'keep', input: 'T = new TokenStore()' },

  { name: 'hide: T=login(P=<6 alnum>)', mode: 'hide', input: `${T}=login(P=${six})`, secret: six },
  { name: 'hide: T=login(P=<9 letters>)', mode: 'hide', input: `${T}=login(P=${nine})`, secret: nine },
  { name: 'hide: S = connect(<10 alnum unquoted>)', mode: 'hide', input: `${S} = connect(${tenConn})`, secret: tenConn },
  { name: 'hide: T: decode("<12 letters>")', mode: 'hide', input: `${T}: decode("${twelve}")`, secret: twelve },
  { name: 'hide: P=<word unclosed paren>', mode: 'hide', input: `${P}=${wordParen}(abcdef`, secret: wordParen },
  { name: 'hide: P=<word with digit unclosed paren>', mode: 'hide', input: `${P}=${wordDigitParen}(letters`, secret: wordDigitParen },
  { name: 'hide: T="<letters(letters)>"', mode: 'hide', input: `${T}="${quotedParen}"`, secret: quotedParen },
  { name: 'hide: S = open("x"); T = <12 mixed>', mode: 'hide', input: `${S} = open("x"); ${T} = ${twelveMixed}`, secret: twelveMixed },
  { name: 'hide: T = <16 mixed> no call', mode: 'hide', input: `${T} = ${sixteenMixed}`, secret: sixteenMixed },
  { name: 'hide: X-Auth-Token header mixed', mode: 'hide', input: `X-Auth-Token: ${sixteenMixed}`, secret: sixteenMixed },
  { name: 'hide: JSON {"sessionId":"<20 mixed>"}', mode: 'hide', input: `{"${S}Id":"${twentyMixed}"}`, secret: twentyMixed },
  { name: 'hide: two lines, line1 getToken line2 P=<10 mixed>', mode: 'hide', input: `${T} = getToken()\n${P}=${tenMixed}`, secret: tenMixed },
  { name: 'keep: code shape 0', mode: 'keep', input: `if ${T}: return x` },
  { name: 'keep: code shape 1', mode: 'keep', input: `if not ${T}: raise ValueError` },
  { name: 'keep: code shape 2', mode: 'keep', input: `${T} = self.${T}` },
  { name: 'keep: code shape 3', mode: 'keep', input: `this.${T} = this.${T};` },
  { name: 'keep: code shape 4', mode: 'keep', input: `${T} = process.env.TOKEN` },
  { name: 'keep: code shape 5', mode: 'keep', input: `const ${T} = process.env.API_TOKEN;` },
  { name: 'keep: code shape 6', mode: 'keep', input: `  ${T}: this.${T},` },
  { name: 'hide: near code shape 0', mode: 'hide', input: `${T}: return${six}`, secret: six },
  { name: 'hide: near code shape 1', mode: 'hide', input: `${T} = self.${tenMixed}`, secret: tenMixed },
  { name: 'hide: near code shape 2', mode: 'hide', input: `${T}=process.env.${sixteenMixed}`, secret: sixteenMixed },
  { name: 'hide: near code shape 3', mode: 'hide', input: `if ${T}: ${twelve}`, secret: twelve },
  { name: 'hide: near code shape 4', mode: 'hide', input: `if ${T}: return ${P}=${nine}`, secret: nine },
  { name: 'hide: near code shape 5', mode: 'hide', input: `${T} = \"self.${twelve}\"`, secret: twelve },
  { name: 'hide: near code shape 6', mode: 'hide', input: `${P} = other.${twelve}`, secret: twelve },
];

const failures = [];

for (const c of cases) {
  let output;
  try {
    const result = scrub(c.input);
    output = result.text;
  } catch (err) {
    failures.push({
      name: c.name,
      input: c.input,
      output: `<threw: ${err.message}>`,
      expected: c.mode === 'keep' ? 'output equals input' : `credential ${JSON.stringify(c.secret)} absent`,
    });
    continue;
  }

  if (c.mode === 'keep') {
    try {
      assert.equal(output, c.input, 'output must equal input exactly');
    } catch (err) {
      failures.push({
        name: c.name,
        input: c.input,
        output,
        expected: 'output equals input exactly',
        detail: err.message,
      });
    }
  } else {
    try {
      assert.ok(!output.includes(c.secret), `credential ${JSON.stringify(c.secret)} still present in output`);
    } catch (err) {
      failures.push({
        name: c.name,
        input: c.input,
        output,
        expected: `credential ${JSON.stringify(c.secret)} absent`,
        detail: err.message,
      });
    }
  }
}

if (failures.length > 0) {
  for (const f of failures) {
    console.log(`FAIL: ${f.name}`);
    console.log(`  input:   ${JSON.stringify(f.input)}`);
    console.log(`  output:  ${JSON.stringify(f.output)}`);
    console.log(`  expected: ${f.expected}`);
    if (f.detail) console.log(`  detail:  ${f.detail}`);
    console.log('');
  }
  console.log(`${failures.length} failure(s)`);
  process.exitCode = 1;
} else {
  console.log('source code cases passed');
}
