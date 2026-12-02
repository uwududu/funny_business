'use strict';

const SEMICOLON = ';';
// U+037E GREEK QUESTION MARK (visually identical to ASCII ';').
// Never pass this string through Unicode NFC/NFD normalization, which decomposes U+037E into U+003B.
const GREEK_QUESTION_MARK = '\u037E';
const DEFAULT_PROBABILITY = 0.15;
const DEFAULT_DELAY_MS = 1500;

const DISALLOWED_SCHEMES = new Set([
  'output',
  'log',
  'debug',
  'vscode-terminal',
  'git',
  'git-index',
  'scm-input',
  'vscode-scm',
  'vscode-notebook-cell-output',
  'walkThrough',
]);

/**
 * Clamp a probability value into [0, 1], returning fallback if invalid.
 * @param {unknown} value
 * @param {number} [fallback=DEFAULT_PROBABILITY]
 * @returns {number}
 */
function clampProbability(value, fallback = DEFAULT_PROBABILITY) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  if (value < 0) {
    return 0;
  }
  if (value > 1) {
    return 1;
  }
  return value;
}

/**
 * Clamp a delay in milliseconds into [0, 10000].
 * @param {unknown} value
 * @param {number} [fallback=DEFAULT_DELAY_MS]
 * @returns {number}
 */
function clampDelayMs(value, fallback = DEFAULT_DELAY_MS) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  if (value < 0) {
    return 0;
  }
  if (value > 10000) {
    return 10000;
  }
  return Math.round(value);
}

/**
 * Check whether a document change event belongs to an eligible active editor document.
 * @param {{
 *   scheme: string,
 *   languageId: string,
 *   allowedLanguages?: string[],
 *   isActiveEditorDocument: boolean
 * }} params
 * @returns {boolean}
 */
function isDocumentEligible({ scheme, languageId, allowedLanguages, isActiveEditorDocument }) {
  if (!isActiveEditorDocument) {
    return false;
  }
  if (!scheme || DISALLOWED_SCHEMES.has(scheme)) {
    return false;
  }
  if (Array.isArray(allowedLanguages) && allowedLanguages.length > 0) {
    return allowedLanguages.includes(languageId);
  }
  return true;
}

/**
 * Compute post-edit character offsets for every single-character ';' insertion
 * in a VS Code contentChanges batch (handles single and multi-cursor edits).
 * @param {readonly { rangeOffset: number, rangeLength: number, text: string }[]} contentChanges
 * @returns {number[]}
 */
function computeInsertedSemicolonOffsets(contentChanges) {
  if (!Array.isArray(contentChanges) || contentChanges.length === 0) {
    return [];
  }

  // Sort ascending by pre-edit offset so cumulative length deltas adjust later offsets accurately.
  const ordered = contentChanges
    .filter((change) => change && typeof change.rangeOffset === 'number' && typeof change.text === 'string')
    .slice()
    .sort((a, b) => a.rangeOffset - b.rangeOffset);

  const offsets = [];
  let cumulativeDelta = 0;

  for (const change of ordered) {
    const postEditStart = change.rangeOffset + cumulativeDelta;
    if (change.text === SEMICOLON) {
      offsets.push(postEditStart);
    }
    const removedLength = typeof change.rangeLength === 'number' ? change.rangeLength : 0;
    cumulativeDelta += change.text.length - removedLength;
  }

  return offsets;
}

/**
 * Independently select offsets to replace based on the configured probability.
 * @param {readonly number[]} offsets
 * @param {number} probability
 * @param {() => number} [randomFn=Math.random]
 * @returns {number[]}
 */
function selectOffsetsToReplace(offsets, probability, randomFn = Math.random) {
  if (!Array.isArray(offsets) || offsets.length === 0) {
    return [];
  }
  const p = clampProbability(probability);
  if (p <= 0) {
    return [];
  }
  if (p >= 1) {
    return offsets.slice();
  }
  return offsets.filter(() => randomFn() < p);
}

/**
 * Adjust tracked pending offsets after a document change batch; drop any entries whose
 * character was overwritten or deleted.
 * @template {{ offset: number }} T
 * @param {readonly T[]} entries
 * @param {readonly { rangeOffset: number, rangeLength: number, text: string }[]} contentChanges
 * @returns {{ kept: T[], dropped: T[] }}
 */
function adjustPendingOffsets(entries, contentChanges) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { kept: [], dropped: [] };
  }
  if (!Array.isArray(contentChanges) || contentChanges.length === 0) {
    return { kept: entries.slice(), dropped: [] };
  }

  const kept = [];
  const dropped = [];

  for (const entry of entries) {
    let overwritten = false;
    let delta = 0;

    for (const change of contentChanges) {
      const start = change.rangeOffset;
      const len = typeof change.rangeLength === 'number' ? change.rangeLength : 0;
      const end = start + len;

      if (start <= entry.offset && entry.offset < end) {
        overwritten = true;
        break;
      }
      if (end <= entry.offset) {
        delta += change.text.length - len;
      }
    }

    if (overwritten) {
      dropped.push(entry);
    } else {
      entry.offset += delta;
      kept.push(entry);
    }
  }

  return { kept, dropped };
}

/**
 * Decide whether a cursor move means the user has moved away from a pending ';'.
 * @param {{ line: number, character: number }} pendingPos
 * @param {{ line: number, character: number }} activePos
 * @returns {boolean}
 */
function shouldFlushOnSelection(pendingPos, activePos) {
  if (!pendingPos || !activePos) {
    return false;
  }
  if (activePos.line !== pendingPos.line) {
    return true;
  }
  return Math.abs(activePos.character - (pendingPos.character + 1)) > 2;
}

/**
 * Compute the edit action for inserting ';' at the end of a line without duplicating it.
 * @param {string} lineText
 * @returns {{ insert: true, replaceFrom: number, replaceTo: number, targetCharacter: number } | { insert: false, targetCharacter: number }}
 */
function computeLineEndSemicolonAction(lineText) {
  const trimmed = lineText.replace(/[ \t]+$/, '');
  if (trimmed.length === 0) {
    return {
      insert: true,
      replaceFrom: lineText.length,
      replaceTo: lineText.length,
      targetCharacter: lineText.length + 1,
    };
  }
  const lastChar = trimmed[trimmed.length - 1];
  if (lastChar === SEMICOLON || lastChar === GREEK_QUESTION_MARK) {
    return {
      insert: false,
      targetCharacter: trimmed.length,
    };
  }
  return {
    insert: true,
    replaceFrom: trimmed.length,
    replaceTo: lineText.length,
    targetCharacter: trimmed.length + 1,
  };
}

/**
 * Find trailing horizontal whitespace ([ \t]+) spans at the end of every line in text.
 * @param {string} text
 * @returns {{ startOffset: number, endOffset: number }[]}
 */
function findTrailingWhitespaceSpans(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return [];
  }

  const spans = [];
  let lineStart = 0;

  while (lineStart <= text.length) {
    const lfIndex = text.indexOf('\n', lineStart);
    const hasLf = lfIndex !== -1;
    const rawLineEnd = hasLf ? lfIndex : text.length;
    const lineEnd = rawLineEnd > lineStart && text[rawLineEnd - 1] === '\r'
      ? rawLineEnd - 1
      : rawLineEnd;

    let trimStart = lineEnd;
    while (trimStart > lineStart && (text[trimStart - 1] === ' ' || text[trimStart - 1] === '\t')) {
      trimStart -= 1;
    }

    if (trimStart < lineEnd) {
      spans.push({ startOffset: trimStart, endOffset: lineEnd });
    }

    if (!hasLf) {
      break;
    }
    lineStart = lfIndex + 1;
  }

  return spans;
}

/**
 * Find all character offsets of U+037E in a string.
 * @param {string} text
 * @returns {number[]}
 */
function findGreekQuestionMarkOffsets(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return [];
  }
  const offsets = [];
  let index = text.indexOf(GREEK_QUESTION_MARK);
  while (index !== -1) {
    offsets.push(index);
    index = text.indexOf(GREEK_QUESTION_MARK, index + 1);
  }
  return offsets;
}

/**
 * Serialize async tasks per key (e.g., document URI) so concurrent edits do not race.
 * @returns {(key: string, task: () => Promise<unknown>) => Promise<unknown>}
 */
function createPerKeyQueue() {
  const tails = new Map();

  return function enqueue(key, task) {
    const previous = tails.get(key) || Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    const cleanup = next.finally(() => {
      if (tails.get(key) === cleanup) {
        tails.delete(key);
      }
    });
    tails.set(key, cleanup);
    return next;
  };
}

module.exports = {
  SEMICOLON,
  GREEK_QUESTION_MARK,
  DEFAULT_PROBABILITY,
  DEFAULT_DELAY_MS,
  DISALLOWED_SCHEMES,
  clampProbability,
  clampDelayMs,
  isDocumentEligible,
  computeInsertedSemicolonOffsets,
  selectOffsetsToReplace,
  adjustPendingOffsets,
  shouldFlushOnSelection,
  computeLineEndSemicolonAction,
  findTrailingWhitespaceSpans,
  findGreekQuestionMarkOffsets,
  createPerKeyQueue,
};
