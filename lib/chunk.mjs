export function estimateTokens(text) {
  return Math.ceil((text || '').length / 4);
}

function findSplit(text, start, end) {
  const window = text.slice(start, end);
  let i = window.lastIndexOf('\n\n');
  if (i !== -1) return start + i + 2;
  i = window.lastIndexOf('\n');
  if (i !== -1) return start + i + 1;
  for (let j = window.length - 1; j >= 0; j--) {
    const c = window[j];
    if (c === '.' || c === '?' || c === '!') {
      const next = window[j + 1];
      if (next === undefined || next === ' ' || next === '\n' || next === '\r' || next === '\t') {
        return start + j + 1;
      }
    }
  }
  return -1;
}

export function chunkText(text, { maxTokens = 3000, overlapTokens = 100 } = {}) {
  if (!text) return [];
  const maxChars = Math.max(1, maxTokens) * 4;
  const overlapChars = Math.max(0, overlapTokens) * 4;
  const chunks = [];
  let start = 0;
  let index = 0;
  const len = text.length;
  while (start < len) {
    const windowEnd = Math.min(start + maxChars, len);
    const cut = findSplit(text, start, windowEnd);
    let end;
    if (cut !== -1 && cut > start && cut < len && (windowEnd < len || overlapChars === 0)) {
      end = cut;
    } else if (windowEnd === len) {
      end = len;
    } else {
      end = windowEnd;
    }
    const chunkStr = text.slice(start, end);
    chunks.push({ index: index++, text: chunkStr, start, end });
    if (end >= len) break;
    const nextStart = Math.max(0, end - overlapChars);
    start = overlapChars === 0 ? end : nextStart;
    if (start <= chunks[chunks.length - 1].start) start = chunks[chunks.length - 1].start + 1;
    if (start >= len) break;
  }
  return chunks;
}

export function chunkItems(items, { maxTokens = 3000, maxItems = 200, toText = JSON.stringify } = {}) {
  const batches = [];
  let batch = [];
  let batchTokens = 0;
  for (const item of items) {
    const tokens = estimateTokens(toText(item));
    if (batch.length && (batch.length >= maxItems || batchTokens + tokens > maxTokens)) {
      batches.push(batch);
      batch = [];
      batchTokens = 0;
    }
    batch.push(item);
    batchTokens += tokens;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

export function buildMapPrompt(instruction, chunk, i, n) {
  return `You are reading part ${i + 1} of ${n} of a larger input. Only report what is contained in this part; do not infer or include information from other parts. Never invent content that is not present in this part. Reply exactly NONE if this part contains nothing relevant.

Instruction: ${instruction}

Text part:
${chunk.text}`;
}

export function buildReducePrompt(instruction, partials) {
  const list = partials.map((p, i) => `Partial result ${i + 1}:\n${p}`).join('\n\n');
  return `Merge the above partial results into a single, deduplicated final answer. Follow this instruction: ${instruction}. Ignore parts that say NONE or are marked failed. Use only facts present in the partial results and never invent items. If partial results conflict, keep both viewpoints clearly separated and note the conflict.

${list}`;
}

export function planBatches(n, lanes) {
  if (!lanes || lanes.length === 0) throw new Error('lanes must be non-empty');
  const assignment = [];
  for (let i = 0; i < n; i++) assignment.push(lanes[i % lanes.length]);
  return assignment;
}
