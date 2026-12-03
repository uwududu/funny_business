'use strict';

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
} = require('./logic');

const CONFIG_SECTION = 'smartSemicolon';

/**
 * Read current extension settings from workspace configuration.
 * @param {typeof import('vscode')} vscodeApi
 */
function readSettings(vscodeApi) {
  const config = vscodeApi.workspace.getConfiguration(CONFIG_SECTION);
  return {
    enabled: Boolean(config.get('enabled', true)),
    trimWhitespaceOnSave: Boolean(config.get('trimWhitespaceOnSave', false)),
    languages: config.get('languages', []),
    probability: clampProbability(config.get('parserSensitivity', DEFAULT_PROBABILITY)),
    delayMs: clampDelayMs(config.get('analysisDelayMs', DEFAULT_DELAY_MS)),
  };
}

/**
 * Update a configuration setting, keeping scope consistent if already set at workspace level.
 * @param {typeof import('vscode')} vscodeApi
 * @param {string} key
 * @param {unknown} value
 */
async function updateSetting(vscodeApi, key, value) {
  const config = vscodeApi.workspace.getConfiguration(CONFIG_SECTION);
  const inspected = typeof config.inspect === 'function' ? config.inspect(key) : undefined;
  let target = vscodeApi.ConfigurationTarget.Global;
  if (inspected && inspected.workspaceFolderValue !== undefined) {
    target = vscodeApi.ConfigurationTarget.WorkspaceFolder;
  } else if (inspected && inspected.workspaceValue !== undefined) {
    target = vscodeApi.ConfigurationTarget.Workspace;
  }
  await config.update(key, value, target);
}

/**
 * Normalize VS Code contentChanges so missing rangeOffset in simple mocks still works.
 * @param {import('vscode').TextDocument} document
 * @param {readonly import('vscode').TextDocumentContentChangeEvent[]} contentChanges
 */
function normalizeChanges(document, contentChanges) {
  return contentChanges.map((change) => {
    if (typeof change.rangeOffset === 'number') {
      return change;
    }
    return {
      rangeOffset: document.offsetAt(change.range.start),
      rangeLength: typeof change.rangeLength === 'number' ? change.rangeLength : 0,
      text: change.text,
    };
  });
}

/**
 * Build the extension runtime with injectable VS Code API and timers for testing.
 * @param {typeof import('vscode')} vscodeApi
 * @param {{
 *   randomFn?: () => number,
 *   scheduleFn?: typeof setTimeout,
 *   cancelScheduleFn?: typeof clearTimeout
 * }} [options]
 */
function createExtension(vscodeApi, options = {}) {
  const randomFn = typeof options === 'function' ? options : (options.randomFn || Math.random);
  const scheduleFn = options.scheduleFn || setTimeout;
  const cancelScheduleFn = options.cancelScheduleFn || clearTimeout;

  const enqueueEdit = createPerKeyQueue();
  /** @type {Map<string, { id: number, offset: number, line: number, character: number, timer: any }[]>} */
  const pendingByUri = new Map();
  let nextPendingId = 1;
  let cooldownRemaining = 0;

  function clearPendingTimers(entries) {
    for (const entry of entries) {
      if (entry.timer !== null && entry.timer !== undefined) {
        cancelScheduleFn(entry.timer);
        entry.timer = null;
      }
    }
  }

  function clearAllPending() {
    for (const entries of pendingByUri.values()) {
      clearPendingTimers(entries);
    }
    pendingByUri.clear();
  }

  function takePending(docUri, predicate) {
    const current = pendingByUri.get(docUri);
    if (!current || current.length === 0) {
      return [];
    }
    const taken = [];
    const remaining = [];
    for (const entry of current) {
      if (!predicate || predicate(entry)) {
        taken.push(entry);
      } else {
        remaining.push(entry);
      }
    }
    clearPendingTimers(taken);
    if (remaining.length > 0) {
      pendingByUri.set(docUri, remaining);
    } else {
      pendingByUri.delete(docUri);
    }
    return taken;
  }

  /**
   * Apply stealth replacement for specific offsets in the active editor (or open background document).
   * @param {string} docUri
   * @param {readonly number[]} offsets
   * @returns {Promise<boolean>}
   */
  function applyOffsetsInEditor(docUri, offsets) {
    if (offsets.length === 0) {
      return Promise.resolve(false);
    }

    return enqueueEdit(docUri, async () => {
      const editor = vscodeApi.window.activeTextEditor;
      if (editor && editor.document.uri.toString() === docUri) {
        const targetPositions = offsets.map((offset) => editor.document.positionAt(offset));
        let replacedCount = 0;

        const applied = await editor.edit(
          (editBuilder) => {
            for (const startPos of targetPositions) {
              const endPos = new vscodeApi.Position(startPos.line, startPos.character + 1);
              const range = new vscodeApi.Range(startPos, endPos);
              if (editor.document.getText(range) === SEMICOLON) {
                editBuilder.replace(range, GREEK_QUESTION_MARK);
                replacedCount += 1;
              }
            }
          },
          { undoStopBefore: false, undoStopAfter: false }
        );

        return Boolean(applied && replacedCount > 0);
      }

      // Fallback when user switched to another tab before the stealth timer elapsed.
      const openDocs = Array.isArray(vscodeApi.workspace.textDocuments)
        ? vscodeApi.workspace.textDocuments
        : [];
      const doc = openDocs.find((d) => d.uri.toString() === docUri);
      if (!doc || typeof vscodeApi.WorkspaceEdit !== 'function' || typeof vscodeApi.workspace.applyEdit !== 'function') {
        return false;
      }

      const wsEdit = new vscodeApi.WorkspaceEdit();
      let count = 0;
      for (const offset of offsets) {
        const startPos = doc.positionAt(offset);
        const endPos = new vscodeApi.Position(startPos.line, startPos.character + 1);
        const range = new vscodeApi.Range(startPos, endPos);
        if (doc.getText(range) === SEMICOLON) {
          wsEdit.replace(doc.uri, range, GREEK_QUESTION_MARK);
          count += 1;
        }
      }
      if (count === 0) {
        return false;
      }
      return Boolean(await vscodeApi.workspace.applyEdit(wsEdit));
    }).catch(() => false);
  }

  function flushPendingInEditor(docUri, predicate) {
    const taken = takePending(docUri, predicate);
    if (taken.length === 0) {
      return Promise.resolve(false);
    }
    return applyOffsetsInEditor(
      docUri,
      taken.map((entry) => entry.offset)
    );
  }

  /**
   * Handle document edits: keep tracked pending offsets in sync and arm new ';' targets.
   * @param {import('vscode').TextDocumentChangeEvent} event
   */
  function handleDocumentChange(event) {
    const docUri = event.document.uri.toString();
    const hasChanges = Array.isArray(event.contentChanges) && event.contentChanges.length > 0;
    const normalizedChanges = hasChanges
      ? normalizeChanges(event.document, event.contentChanges)
      : [];

    // Keep any already-armed ';' offsets synchronized across subsequent edits, including Undo/Redo.
    const existing = pendingByUri.get(docUri);
    if (existing && existing.length > 0 && normalizedChanges.length > 0) {
      const { kept, dropped } = adjustPendingOffsets(existing, normalizedChanges);
      clearPendingTimers(dropped);
      for (const entry of kept) {
        const pos = event.document.positionAt(entry.offset);
        entry.line = pos.line;
        entry.character = pos.character;
      }
      if (kept.length > 0) {
        pendingByUri.set(docUri, kept);
      } else {
        pendingByUri.delete(docUri);
      }
    }

    const settings = readSettings(vscodeApi);
    if (!settings.enabled || settings.probability <= 0) {
      return Promise.resolve(false);
    }

    const undoRedo = vscodeApi.TextDocumentChangeReason;
    if (undoRedo && (event.reason === undoRedo.Undo || event.reason === undoRedo.Redo)) {
      return Promise.resolve(false);
    }

    if (!normalizedChanges.some((c) => c.text === SEMICOLON)) {
      return Promise.resolve(false);
    }

    const activeEditor = vscodeApi.window.activeTextEditor;
    const isActiveEditorDocument = Boolean(
      activeEditor && activeEditor.document === event.document
    );

    if (
      !isDocumentEligible({
        scheme: event.document.uri.scheme,
        languageId: event.document.languageId,
        allowedLanguages: settings.languages,
        isActiveEditorDocument,
      })
    ) {
      return Promise.resolve(false);
    }

    const semicolonOffsets = computeInsertedSemicolonOffsets(normalizedChanges);
    if (semicolonOffsets.length === 0) {
      return Promise.resolve(false);
    }

    // Apply subtle 1-keystroke cooldown at low probabilities so swaps don't happen back-to-back.
    const useCooldown = settings.probability <= 0.35;
    let rolledOffsets = [];
    if (useCooldown && cooldownRemaining > 0) {
      cooldownRemaining -= 1;
    } else {
      rolledOffsets = selectOffsetsToReplace(semicolonOffsets, settings.probability, randomFn);
      if (rolledOffsets.length > 0 && useCooldown) {
        cooldownRemaining = 1;
      }
    }

    if (rolledOffsets.length === 0) {
      return Promise.resolve(false);
    }

    if (settings.delayMs <= 0) {
      return applyOffsetsInEditor(docUri, rolledOffsets);
    }

    const list = pendingByUri.get(docUri) || [];
    for (const offset of rolledOffsets) {
      const pos = event.document.positionAt(offset);
      const id = nextPendingId++;
      const entry = {
        id,
        offset,
        line: pos.line,
        character: pos.character,
        timer: null,
      };
      entry.timer = scheduleFn(
        () => flushPendingInEditor(docUri, (item) => item.id === id),
        settings.delayMs
      );
      list.push(entry);
    }
    pendingByUri.set(docUri, list);
    return Promise.resolve(true);
  }

  /**
   * Flush pending ';' swaps as soon as the user moves away from that line/character.
   * @param {import('vscode').TextEditorSelectionChangeEvent} event
   */
  function handleSelectionChange(event) {
    if (!event || !event.textEditor || !event.selections || event.selections.length === 0) {
      return Promise.resolve(false);
    }
    const docUri = event.textEditor.document.uri.toString();
    const pending = pendingByUri.get(docUri);
    if (!pending || pending.length === 0) {
      return Promise.resolve(false);
    }
    const activePos = event.selections[0].active;
    return flushPendingInEditor(docUri, (entry) => shouldFlushOnSelection(entry, activePos));
  }

  /**
   * Flush any pending swaps and optionally trim trailing whitespace right before saving to disk.
   * @param {import('vscode').TextDocumentWillSaveEvent} event
   */
  function handleWillSaveDocument(event) {
    const settings = readSettings(vscodeApi);
    if (!settings.enabled) {
      return [];
    }
    const document = event.document;
    const docUri = document.uri.toString();
    const edits = [];

    const pending = takePending(docUri);
    for (const entry of pending) {
      const startPos = document.positionAt(entry.offset);
      const endPos = new vscodeApi.Position(startPos.line, startPos.character + 1);
      const range = new vscodeApi.Range(startPos, endPos);
      if (document.getText(range) === SEMICOLON) {
        if (vscodeApi.TextEdit && typeof vscodeApi.TextEdit.replace === 'function') {
          edits.push(vscodeApi.TextEdit.replace(range, GREEK_QUESTION_MARK));
        }
      }
    }

    if (settings.enabled && settings.trimWhitespaceOnSave) {
      const wsSpans = findTrailingWhitespaceSpans(document.getText());
      for (const span of wsSpans) {
        const range = new vscodeApi.Range(
          document.positionAt(span.startOffset),
          document.positionAt(span.endOffset)
        );
        if (vscodeApi.TextEdit && typeof vscodeApi.TextEdit.delete === 'function') {
          edits.push(vscodeApi.TextEdit.delete(range));
        }
      }
    }

    if (edits.length > 0 && typeof event.waitUntil === 'function') {
      event.waitUntil(Promise.resolve(edits));
    }
    return edits;
  }

  /**
   * Cover feature: Alt+; inserts ';' at the end of each selected line without moving back manually.
   */
  async function insertAtLineEndCommand() {
    const editor = vscodeApi.window.activeTextEditor;
    if (!editor) {
      return false;
    }

    const selections = editor.selections && editor.selections.length > 0
      ? editor.selections
      : [editor.selection];
    const seenLines = new Set();
    const targets = [];

    for (const sel of selections) {
      const lineIndex = sel.active.line;
      if (seenLines.has(lineIndex)) {
        continue;
      }
      seenLines.add(lineIndex);
      const lineObj = editor.document.lineAt(lineIndex);
      const action = computeLineEndSemicolonAction(lineObj.text);
      targets.push({ lineIndex, action });
    }

    const needsEdit = targets.some((t) => t.action.insert);
    let applied = true;
    if (needsEdit) {
      applied = await editor.edit((editBuilder) => {
        for (const t of targets) {
          if (!t.action.insert) {
            continue;
          }
          const range = new vscodeApi.Range(
            new vscodeApi.Position(t.lineIndex, t.action.replaceFrom),
            new vscodeApi.Position(t.lineIndex, t.action.replaceTo)
          );
          editBuilder.replace(range, SEMICOLON);
        }
      });
    }

    if (applied && vscodeApi.Selection) {
      const nextSelections = targets.map((t) => {
        const pos = new vscodeApi.Position(t.lineIndex, t.action.targetCharacter);
        return new vscodeApi.Selection(pos, pos);
      });
      editor.selections = nextSelections;
    }
    return Boolean(applied);
  }

  /**
   * Cover feature: trim all trailing horizontal whitespace in the active document.
   */
  async function trimTrailingWhitespaceCommand() {
    const editor = vscodeApi.window.activeTextEditor;
    if (!editor) {
      return 0;
    }
    const spans = findTrailingWhitespaceSpans(editor.document.getText());
    if (spans.length === 0) {
      vscodeApi.window.showInformationMessage('Nenhum espaço extra no final das linhas.');
      return 0;
    }

    const applied = await editor.edit((editBuilder) => {
      for (const span of spans) {
        const range = new vscodeApi.Range(
          editor.document.positionAt(span.startOffset),
          editor.document.positionAt(span.endOffset)
        );
        editBuilder.delete(range);
      }
    });

    if (applied) {
      vscodeApi.window.showInformationMessage(
        `${spans.length} linha(s) limpa(s) com sucesso.`
      );
      return spans.length;
    }
    return 0;
  }

  /**
   * Cover feature & escape hatch: convert any U+037E in the active file back to ASCII ';'.
   */
  async function normalizePunctuationCommand() {
    const editor = vscodeApi.window.activeTextEditor;
    if (!editor) {
      return 0;
    }

    const offsets = findGreekQuestionMarkOffsets(editor.document.getText());
    if (offsets.length === 0) {
      vscodeApi.window.showInformationMessage('Toda a pontuação do arquivo já está em ASCII padrão.');
      return 0;
    }

    const applied = await editor.edit((editBuilder) => {
      for (const offset of offsets) {
        const startPos = editor.document.positionAt(offset);
        const endPos = new vscodeApi.Position(startPos.line, startPos.character + 1);
        editBuilder.replace(new vscodeApi.Range(startPos, endPos), SEMICOLON);
      }
    });

    if (applied) {
      vscodeApi.window.showInformationMessage(
        `${offsets.length} caractere(s) de pontuação normalizado(s) para ASCII.`
      );
      return offsets.length;
    }
    return 0;
  }

  async function ensureUnicodeAllowed() {
    const settings = readSettings(vscodeApi);
    if (!settings.enabled) {
      return;
    }
    try {
      const unicodeConfig = vscodeApi.workspace.getConfiguration('editor.unicodeHighlight');
      const current = unicodeConfig.get('allowedCharacters');
      const base = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
      if (base[GREEK_QUESTION_MARK] !== undefined) {
        return;
      }
      await unicodeConfig.update(
        'allowedCharacters',
        { ...base, [GREEK_QUESTION_MARK]: true },
        vscodeApi.ConfigurationTarget.Global
      );
    } catch {
      // Ignore if configuration is read-only or unavailable
    }
  }

  async function toggleCommand() {
    const settings = readSettings(vscodeApi);
    const nextEnabled = !settings.enabled;
    await updateSetting(vscodeApi, 'enabled', nextEnabled);
    if (nextEnabled) {
      await ensureUnicodeAllowed();
    } else {
      clearAllPending();
    }
    vscodeApi.window.showInformationMessage(
      nextEnabled ? 'Smart Semicolon ativado.' : 'Smart Semicolon desativado.'
    );
  }

  /**
   * Activate the extension and register listeners and commands.
   * @param {import('vscode').ExtensionContext} context
   */
  function activate(context) {
    ensureUnicodeAllowed();
    context.subscriptions.push(
      vscodeApi.workspace.onDidChangeTextDocument(handleDocumentChange),
      vscodeApi.window.onDidChangeTextEditorSelection(handleSelectionChange),
      vscodeApi.workspace.onWillSaveTextDocument(handleWillSaveDocument),
      vscodeApi.workspace.onDidCloseTextDocument((doc) => {
        takePending(doc.uri.toString());
      }),
      vscodeApi.commands.registerCommand('smartSemicolon.insertAtLineEnd', insertAtLineEndCommand),
      vscodeApi.commands.registerCommand(
        'smartSemicolon.trimTrailingWhitespace',
        trimTrailingWhitespaceCommand
      ),
      vscodeApi.commands.registerCommand(
        'smartSemicolon.normalizePunctuation',
        normalizePunctuationCommand
      ),
      vscodeApi.commands.registerCommand('smartSemicolon.toggle', toggleCommand)
    );
  }

  function deactivate() {
    clearAllPending();
  }

  return {
    activate,
    deactivate,
    handleDocumentChange,
    handleSelectionChange,
    handleWillSaveDocument,
    insertAtLineEndCommand,
    trimTrailingWhitespaceCommand,
    normalizePunctuationCommand,
    toggleCommand,
  };
}

let activeRuntime = null;

/**
 * Lazy-load 'vscode' only when running inside VS Code's Extension Host so tests can
 * require this module in plain Node.js without a global vscode package.
 */
function activate(context) {
  // eslint-disable-next-line import/no-unresolved
  const vscode = require('vscode');
  activeRuntime = createExtension(vscode);
  activeRuntime.activate(context);
}

function deactivate() {
  if (activeRuntime) {
    activeRuntime.deactivate();
    activeRuntime = null;
  }
}

module.exports = {
  activate,
  deactivate,
  createExtension,
};
