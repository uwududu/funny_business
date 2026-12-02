'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  SEMICOLON,
  GREEK_QUESTION_MARK,
  DEFAULT_PROBABILITY,
  DEFAULT_DELAY_MS,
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
} = require('../src/logic');

test('Unicode constants match ASCII semicolon and U+037E Greek Question Mark', () => {
  assert.equal(SEMICOLON, ';');
  assert.equal(SEMICOLON.codePointAt(0), 0x003b);
  assert.equal(GREEK_QUESTION_MARK, '\u037E');
  assert.equal(GREEK_QUESTION_MARK.codePointAt(0), 0x037e);
  assert.notEqual(GREEK_QUESTION_MARK, SEMICOLON);
  assert.equal(GREEK_QUESTION_MARK.length, 1);
  assert.equal(Buffer.from(GREEK_QUESTION_MARK, 'utf8').toString('hex'), 'cdbe');
});

test('clampProbability and clampDelayMs clamp values and handle invalid inputs', () => {
  assert.equal(clampProbability(0), 0);
  assert.equal(clampProbability(0.25), 0.25);
  assert.equal(clampProbability(1), 1);
  assert.equal(clampProbability(-0.5), 0);
  assert.equal(clampProbability(2), 1);
  assert.equal(clampProbability(Number.NaN), DEFAULT_PROBABILITY);
  assert.equal(clampProbability('0.5'), DEFAULT_PROBABILITY);

  assert.equal(clampDelayMs(0), 0);
  assert.equal(clampDelayMs(1250.4), 1250);
  assert.equal(clampDelayMs(-10), 0);
  assert.equal(clampDelayMs(99999), 10000);
  assert.equal(clampDelayMs(undefined), DEFAULT_DELAY_MS);
});

test('isDocumentEligible enforces active editor, scheme, and optional language filter', () => {
  assert.equal(
    isDocumentEligible({
      scheme: 'file',
      languageId: 'javascript',
      allowedLanguages: [],
      isActiveEditorDocument: true,
    }),
    true
  );

  assert.equal(
    isDocumentEligible({
      scheme: 'untitled',
      languageId: 'plaintext',
      allowedLanguages: [],
      isActiveEditorDocument: true,
    }),
    true
  );

  assert.equal(
    isDocumentEligible({
      scheme: 'file',
      languageId: 'javascript',
      allowedLanguages: [],
      isActiveEditorDocument: false,
    }),
    false
  );

  assert.equal(
    isDocumentEligible({
      scheme: 'output',
      languageId: 'Log',
      allowedLanguages: [],
      isActiveEditorDocument: true,
    }),
    false
  );

  assert.equal(
    isDocumentEligible({
      scheme: 'file',
      languageId: 'python',
      allowedLanguages: ['javascript', 'typescript'],
      isActiveEditorDocument: true,
    }),
    false
  );
});

test('computeInsertedSemicolonOffsets handles single, pasted, and multi-cursor edits', () => {
  assert.deepEqual(
    computeInsertedSemicolonOffsets([{ rangeOffset: 9, rangeLength: 0, text: ';' }]),
    [9]
  );

  assert.deepEqual(
    computeInsertedSemicolonOffsets([{ rangeOffset: 0, rangeLength: 0, text: 'let x = 1;' }]),
    []
  );

  assert.deepEqual(
    computeInsertedSemicolonOffsets([
      { rangeOffset: 2, rangeLength: 0, text: ';' },
      { rangeOffset: 1, rangeLength: 0, text: ';' },
    ]),
    [1, 3]
  );
});

test('selectOffsetsToReplace respects boundary and stochastic probabilities', () => {
  assert.deepEqual(selectOffsetsToReplace([1, 5, 9], 0, () => 0), []);
  assert.deepEqual(selectOffsetsToReplace([1, 5, 9], 1, () => 0.9999), [1, 5, 9]);

  const rolls = [0.1, 0.5, 0.29];
  let idx = 0;
  assert.deepEqual(
    selectOffsetsToReplace([1, 5, 9], 0.3, () => rolls[idx++]),
    [1, 9]
  );
});

test('adjustPendingOffsets shifts offsets on prior edits and drops deleted targets', () => {
  const entries = [
    { id: 1, offset: 10 },
    { id: 2, offset: 25 },
  ];

  // Insert 3 chars at offset 2 (shifts both), delete 1 char at offset 25 (drops id 2)
  const { kept, dropped } = adjustPendingOffsets(entries, [
    { rangeOffset: 25, rangeLength: 1, text: '' },
    { rangeOffset: 2, rangeLength: 0, text: 'abc' },
  ]);

  assert.deepEqual(kept, [{ id: 1, offset: 13 }]);
  assert.deepEqual(dropped, [{ id: 2, offset: 25 }]);
});

test('shouldFlushOnSelection detects line change or cursor jump away from semicolon', () => {
  assert.equal(shouldFlushOnSelection({ line: 2, character: 10 }, { line: 2, character: 11 }), false);
  assert.equal(shouldFlushOnSelection({ line: 2, character: 10 }, { line: 2, character: 12 }), false);
  assert.equal(shouldFlushOnSelection({ line: 2, character: 10 }, { line: 3, character: 0 }), true);
  assert.equal(shouldFlushOnSelection({ line: 2, character: 10 }, { line: 2, character: 3 }), true);
});

test('computeLineEndSemicolonAction handles normal lines, trailing whitespace, empty lines, and existing semicolons', () => {
  assert.deepEqual(computeLineEndSemicolonAction('let a = 1   '), {
    insert: true,
    replaceFrom: 9,
    replaceTo: 12,
    targetCharacter: 10,
  });

  assert.deepEqual(computeLineEndSemicolonAction('    '), {
    insert: true,
    replaceFrom: 4,
    replaceTo: 4,
    targetCharacter: 5,
  });

  assert.deepEqual(computeLineEndSemicolonAction('let a = 1;  '), {
    insert: false,
    targetCharacter: 10,
  });

  assert.deepEqual(computeLineEndSemicolonAction(`let a = 1${GREEK_QUESTION_MARK}`), {
    insert: false,
    targetCharacter: 10,
  });
});

test('findTrailingWhitespaceSpans handles LF, CRLF, and EOF lines', () => {
  const sample = 'alpha  \r\nbeta\t\ngamma\n   ';
  const spans = findTrailingWhitespaceSpans(sample);
  assert.deepEqual(
    spans.map((s) => sample.slice(s.startOffset, s.endOffset)),
    ['  ', '\t', '   ']
  );
});

test('findGreekQuestionMarkOffsets locates all U+037E occurrences', () => {
  const sample = `let a = 1${GREEK_QUESTION_MARK}\nlet b = 2;\nlet c = 3${GREEK_QUESTION_MARK}`;
  const offsets = findGreekQuestionMarkOffsets(sample);
  assert.deepEqual(offsets, [9, sample.length - 1]);
  assert.deepEqual(findGreekQuestionMarkOffsets('let a = 1;'), []);
});

test('createPerKeyQueue serializes edits per key even when a task rejects', async () => {
  const enqueue = createPerKeyQueue();
  const trace = [];

  const first = enqueue('doc://1', async () => {
    await new Promise((r) => setTimeout(r, 15));
    trace.push('first');
    throw new Error('boom');
  });

  const second = enqueue('doc://1', async () => {
    trace.push('second');
    return 'ok';
  });

  await assert.rejects(first, /boom/);
  assert.equal(await second, 'ok');
  assert.deepEqual(trace, ['first', 'second']);
});
