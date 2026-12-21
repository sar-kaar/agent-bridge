import { performance } from 'perf_hooks';

const defaultNormalize = (text) => {
  if (typeof text !== 'string') return '';
  const lowered = text.toLowerCase().replace(/[\p{P}\p{S}]/gu, ' ').trim();
  const line = lowered.split('\n')[0].trim();
  if (/^not\s+vulnerable\b/.test(line)) return 'not vulnerable';
  const firstWord = line.split(/\s+/)[0];
  if (['yes', 'no', 'true', 'false', 'safe', 'unsafe', 'vulnerable'].includes(firstWord)) return firstWord;
  return line;
};

const truncate = (text, maxChars = 4000) => {
  if (text.length <= maxChars) {
    return [text, false];
  }
  return [text.substring(0, maxChars - 3) + '...', true];
};

/**
 * buildJudgePrompt(question, answers) -> { system, prompt }
 * Answers: [{ id: 'A', provider, model, text }]
 */
export const buildJudgePrompt = (question, answers, options = {}) => {
  const maxChars = options.maxChars ?? 4000;

  // Truncate each answer and track which were truncated
  const truncatedAnswers = answers.map((ans) => {
    const [truncated, wasTruncated] = truncate(ans.text, maxChars);
    return {
      ...ans,
      text: truncated,
      truncated: wasTruncated
    };
  });

  // Build answer summaries for the prompt
  const answerSummaries = truncatedAnswers.map((ans, idx) => {
    const truncNote = ans.truncated ? '\n(Note: answer was truncated to maxChars)' : '';
    return 'Answer ' + ans.id + ' (from ' + ans.provider + '/' + ans.model + '):' + truncNote + '\n' + ans.text;
  }).join('\n\n');

  const system = 'You are an expert LLM judge evaluating model answers.';

  // Build the prompt using string concatenation to avoid template literal issues with backticks
  var prompt = 'Rate each answer from 0-10 on:\n';
  prompt += '1. Correctness (factual accuracy)\n';
  prompt += '2. Completeness (addresses all aspects of the question)\n';
  prompt += '3. Usefulness (practical value)\n';
  prompt += '\n';
  prompt += 'Also: point out any factual errors in each answer, then output a FINAL merged best answer.\n';
  prompt += '\n';
  prompt += 'The judge must reply with ONLY a fenced JSON block in this exact shape:' + '\n';
  prompt += '\`\`\`json\n';
  prompt += '{"scores":{"A":7,"B":3},"best":"A","issues":{"B":"<factual errors about B>"},"merged":"<the merged best answer>"}\n';
  prompt += '\`\`\`' + '\n';
  prompt += '\n';
  prompt += 'Do NOT include any reasoning text outside the JSON block.\n';
  prompt += '\n';
  prompt += 'Question: "' + question + '"' + '\n\n';
  prompt += 'Answer options:\n';
  prompt += answerSummaries + '\n\n';
  prompt += 'Provide your judgment now:';

  return { system, prompt };
};

/**
 * parseJudge(text, ids) -> { scores, best, issues, merged, ok }
 * Robustly extracts JSON from judge output, tolerating various formats.
 */
export const parseJudge = (text, ids = []) => {
  if (typeof text !== 'string') {
    return { scores: {}, best: null, issues: {}, merged: '', ok: false };
  }

  // Try to find JSON block - first with fences, then without
  let jsonText = text;

  // Try extracting from ```json ... ``` or ``` ...
  var fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    jsonText = fenceMatch[1];
  }

  // Try to find the outer { ... } block
  var startIdx = jsonText.indexOf('{');
  var endIdx = jsonText.lastIndexOf('}');
  if (startIdx >= 0 && endIdx > startIdx) {
    jsonText = jsonText.substring(startIdx, endIdx + 1);
  }

  // Try to parse as JSON
  var parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch (e) {
    // Try repairing: remove trailing commas, fix single quotes
    var repaired = jsonText
      // Remove trailing commas before } or ]
      .replace(/,\s*}/g, '}')
      .replace(/,\s*\]/g, ']')
      // Replace single quotes around keys/values with double quotes
      .replace(/'/g, '"');

    // Ensure we have proper double-quoted keys
    try {
      parsed = JSON.parse(repaired);
    } catch (e2) {
      // Last resort: return failure
      return { scores: {}, best: null, issues: {}, merged: '', ok: false };
    }
  }

  // Validate and extract scores
  var validIds = new Set(Array.isArray(ids) ? ids : Object.keys(parsed?.scores || {}));
  var scores = {};
  var best = null;
  var bestScore = -1;

  // Extract scores for known ids
  var scoreObj = parsed.scores || {};
  for (var [key, value] of Object.entries(scoreObj)) {
    var id = key.trim();
    // Ignore unknown ids
    if (!validIds.has(id)) continue;
    var num = Number(value);
    if (!isNaN(num)) {
      var clamped = Math.max(0, Math.min(10, num));
      scores[id] = clamped;
      if (clamped > bestScore) {
        bestScore = clamped;
        best = id;
      }
    }
  }

  // If best is missing, pick highest score
  if (!best && Object.keys(scores).length > 0) {
    best = Object.keys(scores).reduce(function(a, b) { return scores[a] > scores[b] ? a : b; });
    bestScore = scores[best];
  }

  // Extract issues
  var issues = {};
  if (parsed.issues) {
    for (var [key, value] of Object.entries(parsed.issues)) {
      var id = key.trim();
      if (validIds.has(id)) {
        issues[id] = String(value);
      }
    }
  }

  // Extract merged answer
  var merged = parsed.merged || '';

  // Check if we have at least some valid data
  var hasValidScores = Object.keys(scores).length > 0;

  return {
    scores: scores,
    best: best,
    issues: issues,
    merged: merged,
    ok: hasValidScores || (parsed.best !== undefined ? true : false)
  };
};

/**
 * majorityVote(answers, { normalize }) -> { winner, counts, agreement }
 * For yes/no / short-verdict questions.
 * normalize: function(text) => string (default: lowercase first verdict word or first line)
 */
export const majorityVote = (answers, options = {}) => {
  var normalize = options.normalize || defaultNormalize;

  // Normalize each answer and track per-answer results
  var normalized = answers.map(function(ans) { return normalize(typeof ans === 'string' ? ans : ans?.text); });

  // Count occurrences of each normalized value
  var counts = {};
  normalized.forEach(function(norm) {
    counts[norm] = (counts[norm] || 0) + 1;
  });

  // Find the winner (highest count)
  var winner = null;
  var maxCount = 0;

  for (var [norm, count] of Object.entries(counts)) {
    if (count > maxCount) {
      maxCount = count;
      winner = norm;
    } else if (count === maxCount) {
      // Tie: winner becomes null if there's a genuine tie
      winner = null;
    }
  }

  // Calculate agreement: share of answers matching the winner
  var matching = 0;
  if (winner !== null) {
    matching = counts[winner] || 0;
  } else {
    // No clear winner - agreement is 0
    matching = 0;
  }

  var agreement = answers.length > 0 ? matching / answers.length : 0;

  return {
    winner: winner,
    counts: counts,
    agreement: agreement
  };
};

/**
 * agreementScore(texts) -> number 0-1
 * Rough similarity of a set of texts using token Jaccard averaged over pairs.
 */
export const agreementScore = function(texts) {
  if (texts.length < 2) {
    return 1; // Single text or empty is "perfectly" similar to itself
  }

  var totalJaccard = 0;
  var pairCount = 0;

  for (var i = 0; i < texts.length; i++) {
    for (var j = i + 1; j < texts.length; j++) {
      var setA = new Set(texts[i].split(/\s+/));
      var setB = new Set(texts[j].split(/\s+/));

      var intersection = new Set([...setA].filter(x => setB.has(x)));
      var union = new Set([...setA, ...setB]);

      var jaccard = union.size > 0 ? intersection.size / union.size : 1;
      totalJaccard += jaccard;
      pairCount++;
    }
  }

  if (pairCount === 0) return 1;

  return totalJaccard / pairCount;
};
