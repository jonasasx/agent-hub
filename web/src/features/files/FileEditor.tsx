/**
 * The editor of a file tab (change file-editing, design D5): CodeMirror 6 with line numbers, history, search and the language
 * of the file by its name (`@codemirror/language-data` loads one language package on demand). The whole module is a lazy chunk:
 * the viewer loads it only on «Правка». Colours come from the tokens of the app (both themes): `classHighlighter` gives the
 * tokens `tok-*` classes, `editor.css` paints them.
 * The text goes to `useFileEditor` through `bind` (asked for only when it saves); every change calls `onChange`.
 * Requirement (file-editing): Режим правки текстового файла.
 */
import { useEffect, useRef } from 'react';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, indentOnInput, LanguageDescription, syntaxHighlighting } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState, Transaction } from '@codemirror/state';
import { drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from '@codemirror/view';
import { classHighlighter } from '@lezer/highlight';
import { baseName } from './paths';
import type { EditorHandle } from './useFileEditor';
import './editor.css';

export interface FileEditorProps {
  path: string;
  initialText: string;
  /** The label of the editor for screen readers: the name of the file. */
  label: string;
  bind: (handle: EditorHandle | null) => void;
  onChange: () => void;
  /** Focus left the editor or Ctrl+S: save now. */
  onFlush: () => void;
}

/** The language of a file by its name, null when none is known (the text is shown without colours). */
export function languageFor(path: string): LanguageDescription | null {
  return LanguageDescription.matchFilename(languages, baseName(path));
}

export default function FileEditor({ path, initialText, label, bind, onChange, onFlush }: FileEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const handlers = useRef({ onChange, onFlush });
  useEffect(() => {
    handlers.current = { onChange, onFlush };
  }, [onChange, onFlush]);

  useEffect(() => {
    const parent = host.current;
    if (!parent) return;
    const language = new Compartment();
    // a text put in by setText is not an edit: no onChange, no step of «Отменить»
    let applying = false;
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: initialText,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          history(),
          drawSelection(),
          indentOnInput(),
          bracketMatching(),
          highlightActiveLine(),
          highlightSelectionMatches(),
          search({ top: true }),
          syntaxHighlighting(classHighlighter),
          // Ctrl+S saves at once instead of the browser's «Save page»
          keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => (handlers.current.onFlush(), true) }]),
          keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({ 'aria-label': label }),
          language.of([]),
          EditorView.updateListener.of(u => {
            if (u.docChanged && !applying) handlers.current.onChange();
          }),
          EditorView.domEventHandlers({
            blur: () => {
              handlers.current.onFlush();
            },
          }),
        ],
      }),
    });
    let alive = true;
    const desc = languageFor(path);
    if (desc) {
      // the language package arrives a moment later; the text is editable meanwhile
      void desc.load().then(
        support => {
          if (alive) view.dispatch({ effects: language.reconfigure(support) });
        },
        () => undefined,
      );
    }
    bind({
      getText: () => view.state.doc.toString(),
      setText: text => {
        const head = Math.min(view.state.selection.main.head, text.length);
        applying = true;
        try {
          view.dispatch({
            changes: { from: 0, to: view.state.doc.length, insert: text },
            selection: { anchor: head },
            annotations: Transaction.addToHistory.of(false),
          });
        } finally {
          applying = false;
        }
      },
    });
    view.focus();
    return () => {
      alive = false;
      // unbind first: the hook keeps the last text for the save on unmount
      bind(null);
      view.destroy();
    };
    // the editor is created once per file; the text that changes later comes through setText
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  return <div ref={host} className="fx-editor" data-testid="file-editor" />;
}
