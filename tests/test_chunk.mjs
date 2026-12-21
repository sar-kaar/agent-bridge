import assert from 'node:assert';
import {
  estimateTokens,
  chunkText,
  chunkItems,
  buildMapPrompt,
  buildReducePrompt,
  planBatches,
} from '../lib/chunk.mjs';

let n = 0;
function t(name, fn) {
  fn();
  n++;
  console.log(`ok - ${name}`);
}

t('estimateTokens rounds up chars/4', () => {
  assert.strictEqual(estimateTokens('abcd'), 1);
  assert.strictEqual(estimateTokens('abcde'), 2);
  assert.strictEqual(estimateTokens(''), 0);
  assert.strictEqual(estimateTokens('a'.repeat(100)), 25);
});

t('chunkText empty input returns []', () => {
  assert.deepStrictEqual(chunkText(''), []);
  assert.deepStrictEqual(chunkText(null), []);
});

t('chunkText small text returns one chunk', () => {
  const chunks = chunkText('hello world', { maxTokens: 3000, overlapTokens: 0 });
  assert.deepStrictEqual(chunks, [{ index: 0, text: 'hello world', start: 0, end: 11 }]);
});

t('chunkText splits at blank lines', () => {
  const chunks = chunkText('alpha\n\nbeta\n\ngamma\n\ndelta', { maxTokens: 3, overlapTokens: 0 });
  assert.deepStrictEqual(
    chunks.map((c) => c.text),
    ['alpha\n\n', 'beta\n\n', 'gamma\n\n', 'delta']
  );
  assert.deepStrictEqual(chunks.map((c) => c.index), [0, 1, 2, 3]);
});

t('chunkText handles final window and covers long markdown', () => {
  const text = Array.from({ length: 200 }, (_, i) => `Paragraph ${i}: ${'x'.repeat(94)}`).join('\n\n');
  const chunks = chunkText(text, { maxTokens: 1500 });
  assert.ok(chunks.length <= 6);
  assert.strictEqual(chunks[0].start, 0);
  assert.strictEqual(chunks[chunks.length - 1].end, text.length);
  for (let i = 1; i < chunks.length; i++) {
    assert.ok(chunks[i].end > chunks[i - 1].end);
    assert.ok(chunks[i - 1].end - chunks[i].start <= 100 * 4 + 200);
  }
});

t('chunkText overlap present between chunks', () => {
  const text = 'word '.repeat(2000);
  const chunks = chunkText(text, { maxTokens: 500, overlapTokens: 50 });
  assert.ok(chunks.length > 1);
  const tail = chunks[0].text.slice(-100);
  assert.strictEqual(chunks[1].text.slice(0, 100), tail);
});

t('chunkText hard cut for one giant line', () => {
  const text = 'z'.repeat(5000);
  const chunks = chunkText(text, { maxTokens: 100, overlapTokens: 0 });
  assert.strictEqual(chunks.length, 13);
  assert.strictEqual(chunks[0].text.length, 400);
  assert.strictEqual(chunks[12].text.length, 200);
  assert.strictEqual(chunks.reduce((acc, c) => acc + c.text.length, 0), 5000);
  assert.deepStrictEqual(chunks.map((c, i) => c.index), [...Array(13).keys()]);
});

t('chunkItems packs under maxItems', () => {
  const batches = chunkItems(['a', 'b', 'c', 'd', 'e'], { maxTokens: 10000, maxItems: 2 });
  assert.deepStrictEqual(batches, [['a', 'b'], ['c', 'd'], ['e']]);
});

t('chunkItems packs under maxTokens', () => {
  const batches = chunkItems(['aaaa', 'bbbb', 'cccc', 'dddd'], { maxTokens: 5, maxItems: 100 });
  assert.deepStrictEqual(batches, [['aaaa', 'bbbb'], ['cccc', 'dddd']]);
});

t('chunkItems oversized item gets its own batch', () => {
  const big = 'x'.repeat(5000);
  const batches = chunkItems(['tiny', big, 'tiny2'], { maxTokens: 100, maxItems: 100 });
  assert.deepStrictEqual(batches, [['tiny'], [big], ['tiny2']]);
});

t('planBatches round robin', () => {
  assert.deepStrictEqual(planBatches(7, ['a', 'b']), ['a', 'b', 'a', 'b', 'a', 'b', 'a']);
  assert.deepStrictEqual(planBatches(4, ['x']), ['x', 'x', 'x', 'x']);
  assert.deepStrictEqual(planBatches(0, ['a', 'b']), []);
});

t('planBatches throws on empty lanes', () => {
  assert.throws(() => planBatches(3, []), /lanes must be non-empty/);
  assert.throws(() => planBatches(3, null), /lanes must be non-empty/);
});

t('buildMapPrompt contains part info and instruction', () => {
  const prompt = buildMapPrompt('Summarize this', { text: 'hello world', index: 0, start: 0, end: 11 }, 0, 3);
  assert.ok(prompt.includes('part 1 of 3'));
  assert.ok(prompt.includes('Summarize this'));
  assert.ok(prompt.includes('hello world'));
  assert.ok(prompt.includes('Only'));
  assert.ok(prompt.includes('exactly NONE'));
  assert.ok(prompt.includes('Never invent'));
});

t('buildReducePrompt mentions deduplicate and conflicts', () => {
  const prompt = buildReducePrompt('Merge answers', ['result A', 'result B']);
  assert.ok(prompt.includes('deduplicated'));
  assert.ok(prompt.includes('conflict'));
  assert.ok(prompt.includes('Ignore parts'));
  assert.ok(prompt.includes('marked failed'));
  assert.ok(prompt.includes('never invent items'));
  assert.ok(prompt.includes('result A'));
  assert.ok(prompt.includes('result B'));
});

console.log(`all passed (${n} cases)`);
