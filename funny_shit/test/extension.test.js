'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { GREEK_QUESTION_MARK, SEMICOLON } = require('../src/logic');
const { createExtension } = require('../src/extension');

class MockPosition {
  constructor(line, character) {
    this.line = line;
    this.character = character;
  }
}

class MockRange {
  constructor(start, end) {
    this.start = start;
    this.end = end;
  }
}

class MockSelection {
  constructor(anchor, active) {
    this.anchor = anchor;
    this.active = active;
  }
}

function createMockDocument(initialText, { uri = 'file:///sample.js', scheme = 'file', languageId = 'javascript' } = {}) {
  let text = initialText;

  function offsetAt(position) {
    const lines = text.split('\n');
    let offset = 0;
    for (let i = 0; i < position.line; i += 1) {
      offset += lines[i].length + 1;
    }
    return offset + position.character;
  }

  function positionAt(offset) {
    const clamped = Math.max(0, Math.min(offset, text.length));
    const slice = text.slice(0, clamped);
    const lines = slice.split('\n');
    return new MockPosition(lines.length - 1, lines[lines.length - 1].length);
  }

  return {
    uri: {
      scheme,
      toString: () => uri,
    },
    languageId,
    offsetAt,
    positionAt,
    lineAt(lineIndex) {
      const lines = text.split('\n');
      return { text: lines[lineIndex] };
    },
    getText(range) {
      if (!range) {
        return text;
      }
      return text.slice(offsetAt(range.start), offsetAt(range.end));
    },
    applyRawEdit(startOffset, endOffset, replacement) {
      text = text.slice(0, startOffset) + replacement + text.slice(endOffset);
    },
  };
}

function createMockVscode({ initialText = '', settings = {}, scheme = 'file', languageId = 'javascript' } = {}) {
  const store = {
    enabled: true,
    trimWhitespaceOnSave: false,
    languages: [],
    parserSensitivity: 0.15,
    analysisDelayMs: 0,
    ...settings,
  };

  const listeners = {
    changeDoc: null,
    changeSelection: null,
    willSave: null,
    closeDoc: null,
  };
  const commands = new Map();
  const infoMessages = [];
  const documents = [];
  const scheduled = [];
  let nextTimerId = 1;

  const document = createMockDocument(initialText, { scheme, languageId });
  documents.push(document);

  const editor = {
    document,
    selection: new MockSelection(new MockPosition(0, 0), new MockPosition(0, 0)),
    selections: [new MockSelection(new MockPosition(0, 0), new MockPosition(0, 0))],
    async edit(callback) {
      const operations = [];
      callback({
        replace(range, replacement) {
          operations.push({
            startOffset: document.offsetAt(range.start),
            endOffset: document.offsetAt(range.end),
            replacement,
          });
        },
        delete(range) {
          operations.push({
            startOffset: document.offsetAt(range.start),
            endOffset: document.offsetAt(range.end),
            replacement: '',
          });
        },
      });
      operations.sort((a, b) => b.startOffset - a.startOffset);
      for (const op of operations) {
        document.applyRawEdit(op.startOffset, op.endOffset, op.replacement);
      }
      return true;
    },
  };

  class MockWorkspaceEdit {
    constructor() {
      this.ops = [];
    }
    replace(uri, range, replacement) {
      this.ops.push({ uri, range, replacement });
    }
  }

  const vscodeApi = {
    Position: MockPosition,
    Range: MockRange,
    Selection: MockSelection,
    WorkspaceEdit: MockWorkspaceEdit,
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    TextDocumentChangeReason: { Undo: 1, Redo: 2 },
    TextEdit: {
      replace: (range, newText) => ({ type: 'replace', range, newText }),
      delete: (range) => ({ type: 'delete', range }),
    },
    window: {
      activeTextEditor: editor,
      showInformationMessage(msg) {
        infoMessages.push(msg);
        return Promise.resolve(undefined);
      },
    },
    workspace: {
      textDocuments: documents,
      getConfiguration(section) {
        if (section === 'editor.unicodeHighlight') {
          return {
            get(key, fallback) {
              return key in store ? store[key] : fallback;
            },
            async update(key, value) {
              store[key] = value;
            },
          };
        }
        return {
          get(key, fallback) {
            return key in store ? store[key] : fallback;
          },
          inspect() {
            return {};
          },
          async update(key, value) {
            store[key] = value;
          },
        };
      },
      async applyEdit(wsEdit) {
        const ops = wsEdit.ops.map((op) => ({
          doc: documents.find((d) => d.uri.toString() === op.uri.toString()),
          startOffset: document.offsetAt(op.range.start),
          endOffset: document.offsetAt(op.range.end),
          replacement: op.replacement,
        }));
        ops.sort((a, b) => b.startOffset - a.startOffset);
        for (const op of ops) {
          op.doc.applyRawEdit(op.startOffset, op.endOffset, op.replacement);
        }
        return true;
      },
      onDidChangeTextDocument(cb) {
        listeners.changeDoc = cb;
        return { dispose() {} };
      },
      onWillSaveTextDocument(cb) {
        listeners.willSave = cb;
        return { dispose() {} };
      },
      onDidCloseTextDocument(cb) {
        listeners.closeDoc = cb;
        return { dispose() {} };
      },
    },
    commands: {
      registerCommand(name, cb) {
        commands.set(name, cb);
        return { dispose() {} };
      },
    },
  };

  vscodeApi.window.onDidChangeTextEditorSelection = (cb) => {
    listeners.changeSelection = cb;
    return { dispose() {} };
  };

  function scheduleFn(fn, delay) {
    const entry = { id: nextTimerId++, fn, delay, cancelled: false };
    scheduled.push(entry);
    return entry;
  }

  function cancelScheduleFn(entry) {
    if (entry) {
      entry.cancelled = true;
    }
  }

  function typeSemicolonAt(offset) {
    const startPos = document.positionAt(offset);
    document.applyRawEdit(offset, offset, SEMICOLON);
    return listeners.changeDoc({
      document,
      reason: undefined,
      contentChanges: [
        {
          range: new MockRange(startPos, startPos),
          rangeOffset: offset,
          rangeLength: 0,
          text: SEMICOLON,
        },
      ],
    });
  }

  return {
    vscodeApi,
    store,
    document,
    editor,
    commands,
    listeners,
    infoMessages,
    scheduled,
    scheduleFn,
    cancelScheduleFn,
    typeSemicolonAt,
  };
}

test('replaces typed semicolon immediately when analysisDelayMs is 0 and roll passes', async () => {
  const mock = createMockVscode({
    initialText: 'const x = 1',
    settings: { parserSensitivity: 0.25, analysisDelayMs: 0 },
  });
  const ext = createExtension(mock.vscodeApi, { randomFn: () => 0.1 });
  ext.activate({ subscriptions: [] });

  const replaced = await mock.typeSemicolonAt(11);
  assert.equal(replaced, true);
  assert.equal(mock.document.getText(), `const x = 1${GREEK_QUESTION_MARK}`);
});

test('keeps semicolon ASCII while user stays on line and swaps silently on line leave', async () => {
  const mock = createMockVscode({
    initialText: 'const x = 1\nconst y = 2',
    settings: { parserSensitivity: 1, analysisDelayMs: 1500 },
  });
  const ext = createExtension(mock.vscodeApi, {
    randomFn: () => 0,
    scheduleFn: mock.scheduleFn,
    cancelScheduleFn: mock.cancelScheduleFn,
  });
  ext.activate({ subscriptions: [] });

  const armed = await mock.typeSemicolonAt(11);
  assert.equal(armed, true);
  // Immediately after typing ';', it still looks completely normal!
  assert.equal(mock.document.getText(), 'const x = 1;\nconst y = 2');
  assert.equal(mock.scheduled.length, 1);

  // Moving within the same line near ';' keeps it pending
  const sameLineResult = await mock.listeners.changeSelection({
    textEditor: mock.editor,
    selections: [new MockSelection(new MockPosition(0, 12), new MockPosition(0, 12))],
  });
  assert.equal(sameLineResult, false);
  assert.equal(mock.document.getText(), 'const x = 1;\nconst y = 2');

  // Moving to line 1 flushes the swap silently and cancels the timer
  const flushed = await mock.listeners.changeSelection({
    textEditor: mock.editor,
    selections: [new MockSelection(new MockPosition(1, 0), new MockPosition(1, 0))],
  });
  assert.equal(flushed, true);
  assert.equal(mock.scheduled[0].cancelled, true);
  assert.equal(mock.document.getText(), `const x = 1${GREEK_QUESTION_MARK}\nconst y = 2`);
});

test('flushes pending semicolon and trims whitespace on willSaveTextDocument', async () => {
  const mock = createMockVscode({
    initialText: 'const x = 1   \nconst y = 2',
    settings: { parserSensitivity: 1, analysisDelayMs: 1500, trimWhitespaceOnSave: true },
  });
  const ext = createExtension(mock.vscodeApi, {
    randomFn: () => 0,
    scheduleFn: mock.scheduleFn,
    cancelScheduleFn: mock.cancelScheduleFn,
  });
  ext.activate({ subscriptions: [] });

  await mock.typeSemicolonAt(26);
  assert.equal(mock.document.getText(), 'const x = 1   \nconst y = 2;');

  let waitedPromise = null;
  mock.listeners.willSave({
    document: mock.document,
    waitUntil(p) {
      waitedPromise = p;
    },
  });

  assert.ok(waitedPromise);
  const edits = await waitedPromise;
  assert.equal(edits.length, 2);
  assert.equal(edits[0].type, 'replace');
  assert.equal(edits[0].newText, GREEK_QUESTION_MARK);
  assert.equal(edits[1].type, 'delete');
  assert.equal(mock.scheduled[0].cancelled, true);
});

test('flushes via stealth timer even if user switched to another tab', async () => {
  const mock = createMockVscode({
    initialText: 'const x = 1',
    settings: { parserSensitivity: 1, analysisDelayMs: 1500 },
  });
  const ext = createExtension(mock.vscodeApi, {
    randomFn: () => 0,
    scheduleFn: mock.scheduleFn,
    cancelScheduleFn: mock.cancelScheduleFn,
  });
  ext.activate({ subscriptions: [] });

  await mock.typeSemicolonAt(11);
  // Switch away from activeTextEditor before timer fires
  mock.vscodeApi.window.activeTextEditor = null;

  await mock.scheduled[0].fn();
  assert.equal(mock.document.getText(), `const x = 1${GREEK_QUESTION_MARK}`);
});

test('cancels pending swap if user deletes semicolon before flush', async () => {
  const mock = createMockVscode({
    initialText: 'const x = 1',
    settings: { parserSensitivity: 1, analysisDelayMs: 1500 },
  });
  const ext = createExtension(mock.vscodeApi, {
    randomFn: () => 0,
    scheduleFn: mock.scheduleFn,
    cancelScheduleFn: mock.cancelScheduleFn,
  });
  ext.activate({ subscriptions: [] });

  await mock.typeSemicolonAt(11);
  // User presses Backspace at offset 11
  mock.document.applyRawEdit(11, 12, '');
  await mock.listeners.changeDoc({
    document: mock.document,
    reason: undefined,
    contentChanges: [
      {
        range: new MockRange(new MockPosition(0, 11), new MockPosition(0, 12)),
        rangeOffset: 11,
        rangeLength: 1,
        text: '',
      },
    ],
  });

  assert.equal(mock.scheduled[0].cancelled, true);
  assert.equal(mock.document.getText(), 'const x = 1');
});

test('low-probability cooldown skips immediate back-to-back swaps', async () => {
  const mock = createMockVscode({
    initialText: 'ab',
    settings: { parserSensitivity: 0.15, analysisDelayMs: 0 },
  });
  const ext = createExtension(mock.vscodeApi, { randomFn: () => 0.01 });
  ext.activate({ subscriptions: [] });

  const first = await mock.typeSemicolonAt(2);
  const second = await mock.typeSemicolonAt(3);
  const third = await mock.typeSemicolonAt(4);

  assert.equal(first, true);
  assert.equal(second, false);
  assert.equal(third, true);
  assert.equal(mock.document.getText(), `ab${GREEK_QUESTION_MARK};${GREEK_QUESTION_MARK}`);
});

test('ignores Undo and Redo events even when change text is semicolon', async () => {
  const mock = createMockVscode({
    initialText: 'const x = 1;',
    settings: { parserSensitivity: 1, analysisDelayMs: 0 },
  });
  const ext = createExtension(mock.vscodeApi, { randomFn: () => 0 });
  ext.activate({ subscriptions: [] });

  const pos = mock.document.positionAt(11);
  const result = await mock.listeners.changeDoc({
    document: mock.document,
    reason: mock.vscodeApi.TextDocumentChangeReason.Undo,
    contentChanges: [
      {
        range: new MockRange(pos, pos),
        rangeOffset: 11,
        rangeLength: 0,
        text: SEMICOLON,
      },
    ],
  });

  assert.equal(result, false);
  assert.equal(mock.document.getText(), 'const x = 1;');
});

test('cover commands insertAtLineEnd, trimTrailingWhitespace, normalizePunctuation, and toggle work cleanly', async () => {
  const mock = createMockVscode({
    initialText: 'const a = 1   \nconst b = 2  ',
    settings: { parserSensitivity: 0, analysisDelayMs: 0 },
  });
  const ext = createExtension(mock.vscodeApi, { randomFn: () => 0 });
  ext.activate({ subscriptions: [] });

  mock.editor.selections = [new MockSelection(new MockPosition(0, 3), new MockPosition(0, 3))];
  const inserted = await mock.commands.get('smartSemicolon.insertAtLineEnd')();
  assert.equal(inserted, true);
  assert.equal(mock.document.getText(), 'const a = 1;\nconst b = 2  ');
  assert.equal(mock.editor.selections[0].active.character, 12);

  const trimmedLines = await mock.commands.get('smartSemicolon.trimTrailingWhitespace')();
  assert.equal(trimmedLines, 1);
  assert.equal(mock.document.getText(), 'const a = 1;\nconst b = 2');

  // Inject U+037E manually at end of document and verify normalizePunctuation restores it
  const endOffset = mock.document.getText().length;
  mock.document.applyRawEdit(endOffset, endOffset, GREEK_QUESTION_MARK);
  const normalized = await mock.commands.get('smartSemicolon.normalizePunctuation')();
  assert.equal(normalized, 1);
  assert.equal(mock.document.getText(), 'const a = 1;\nconst b = 2;');

  await mock.commands.get('smartSemicolon.toggle')();
  assert.equal(mock.store.enabled, false);
  assert.match(mock.infoMessages.at(-1), /desativado/i);
});

test('adds U+037E to editor.unicodeHighlight.allowedCharacters on activate without clobbering existing entries', async () => {
  const mock = createMockVscode({
    initialText: 'const a = 1;',
    settings: {
      allowedCharacters: { '—': true },
    },
  });
  const ext = createExtension(mock.vscodeApi, { randomFn: () => 0 });
  ext.activate({ subscriptions: [] });

  // Wait a microtask for async ensureUnicodeAllowed
  await Promise.resolve();

  assert.deepEqual(mock.store.allowedCharacters, {
    '—': true,
    [GREEK_QUESTION_MARK]: true,
  });
});
