// The CodeMirror editor of a file tab (change file-editing, task 4.2): the language by the name, the text in and out,
// a change of the user calls onChange, a text from the machine does not; Ctrl+S and blur save at once.
// Requirement (file-editing): Режим правки текстового файла.
import { describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import FileEditor, { languageFor } from './FileEditor';
import type { EditorHandle } from './useFileEditor';

function mount(path: string, text: string) {
  let handle: EditorHandle | null = null;
  const bind = vi.fn((h: EditorHandle | null) => {
    if (h) handle = h;
  });
  const onChange = vi.fn();
  const onFlush = vi.fn();
  const r = render(<FileEditor path={path} initialText={text} label="a" bind={bind} onChange={onChange} onFlush={onFlush} />);
  const view = EditorView.findFromDOM(screen.getByTestId('file-editor').querySelector('.cm-editor') as HTMLElement)!;
  return { ...r, view, bind, onChange, onFlush, handle: () => handle! };
}

describe('FileEditor', () => {
  it('knows the language by the name of the file and none for an unknown one', () => {
    expect(languageFor('/a/server.ts')?.name).toBe('TypeScript');
    expect(languageFor('C:\\notes\\README.md')?.name).toBe('Markdown');
    expect(languageFor('/a/conf.yaml')?.name).toBe('YAML');
    expect(languageFor('/a/main.py')?.name).toBe('Python');
    expect(languageFor('/a/data.unknownext')).toBeNull();
  });

  it('shows the text with line numbers and gives it back through bind', () => {
    const e = mount('/a/x.ts', 'const a = 1;\nconst b = 2;\n');
    expect(e.view.state.doc.lines).toBe(3);
    expect(screen.getByTestId('file-editor').querySelector('.cm-lineNumbers')).not.toBeNull();
    expect(e.handle().getText()).toBe('const a = 1;\nconst b = 2;\n');
  });

  it('a change of the user calls onChange; setText (a text from the machine) does not and is not undone', () => {
    const e = mount('/a/x.md', '# a\n');
    act(() => e.view.dispatch({ changes: { from: 3, insert: 'b' } }));
    expect(e.onChange).toHaveBeenCalledTimes(1);
    act(() => e.handle().setText('# from machine\n'));
    expect(e.onChange).toHaveBeenCalledTimes(1);
    expect(e.view.state.doc.toString()).toBe('# from machine\n');
  });

  it('Ctrl+S saves at once', () => {
    const e = mount('/a/x.txt', 'x');
    act(() => {
      e.view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(e.onFlush).toHaveBeenCalled();
  });

  it('unbinds before it goes away (the hook keeps the last text)', () => {
    const e = mount('/a/x.txt', 'x');
    e.unmount();
    expect(e.bind).toHaveBeenLastCalledWith(null);
  });
});
