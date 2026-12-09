// Extracts just the assistant answer text from a raw freebuff tmux TUI capture.
// No dependencies; Node built-ins only (in fact, no imports at all).

const BOX_DRAWING = /[\u2500-\u257F]/;
const ANY_GLYPH = /[\u2500-\u257F\u2580-\u259F\u25A0-\u25FF]/;
const VERTICAL = /^[\s]*(?:[│┃║╎╏┆┇┊┋|])/;
const CORNER_OR_HORIZONTAL = /[\u2500-\u257F]/;

const PROMO_PATTERN =
  /\b(?:Ad|Star on GitHub|invite|mobile app|credits|Report)\b/i;

function nonSpaceChars(line) {
  return line.replace(/\s+/g, '');
}

// A border line is (almost) entirely made of box-drawing/dash/space characters
// and carries at least one box-drawing glyph.
function isHorizontalBorder(line) {
  const chars = nonSpaceChars(line);
  if (chars.length < 3) return false;
  if (!CORNER_OR_HORIZONTAL.test(chars)) return false;
  let glyphLike = 0;
  for (const ch of chars) {
    if (BOX_DRAWING.test(ch) || ch === '-' || ch === '_' || ch === '=') {
      glyphLike += 1;
    }
  }
  return glyphLike / chars.length >= 0.8;
}

// Interior line of a boxed panel: starts with a vertical border glyph.
function isPanelBody(line) {
  return VERTICAL.test(line);
}

// Lines that are mostly block / box-drawing / geometric glyphs, i.e. ASCII art.
function isArtLine(line) {
  const chars = nonSpaceChars(line);
  if (chars.length < 2) return false;
  let glyphs = 0;
  for (const ch of chars) {
    if (ANY_GLYPH.test(ch)) glyphs += 1;
  }
  return glyphs / chars.length >= 0.6;
}

export function cleanFreebuffOutput(raw) {
  const lines = String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const removed = new Set();

  // 1. Boxed promo / ad panels: a bordered region whose text mentions one of
  //    the promo keywords gets removed together with its borders.
  for (let i = 0; i < lines.length; i += 1) {
    if (!isHorizontalBorder(lines[i])) continue;

    let end = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (isHorizontalBorder(lines[j])) {
        end = j;
        break;
      }
    }

    if (end === -1) {
      // Unterminated panel: fall back to the contiguous run of panel-body lines.
      let j = i + 1;
      while (j < lines.length && isPanelBody(lines[j])) j += 1;
      if (j === i + 1) continue;
      end = j - 1;
    }

    const region = lines.slice(i, end + 1).join('\n');
    if (PROMO_PATTERN.test(region)) {
      for (let k = i; k <= end; k += 1) removed.add(k);
      i = end;
    }
  }

  const kept = lines.filter((line, index) => {
    if (removed.has(index)) return false;
    if (line.trim() === '') return false;

    // 2. ASCII-art logo lines.
    if (isArtLine(line)) return false;

    // 3. Input prompt placeholder.
    if (/Enter a coding task|Add to the current task/i.test(line)) return false;

    // 4. "working..." spinner / status line.
    if (/^\W*working\s*(?:\.{2,}|\u2026)/i.test(line.trim())) return false;

    // 5. Bottom status line with the model hint.
    if (/\/model to change/i.test(line)) return false;

    return true;
  });

  return kept.join('\n').trim();
}
