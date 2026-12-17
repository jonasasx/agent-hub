/**
 * The edit mode of a file tab (change file-editing): the lazy editor, the autosave of `useFileEditor` and the bar of a conflict,
 * of a file gone from the machine and of a failed save. The viewer keeps this pane mounted while the mode is on, whatever the
 * machine does, so the text is never lost; it reports the state of the save for the header and takes «Готово» through `ref`.
 * Requirement (file-editing): Режим правки текстового файла; Автосохранение; Конфликт с изменением на машине.
 */
import { lazy, Suspense, useEffect, useImperativeHandle, type Ref } from 'react';
import { useT } from '../../i18n';
import { baseName } from './paths';
import { useFileEditor, type EditStatus } from './useFileEditor';

const FileEditor = lazy(() => import('./FileEditor'));

export interface EditPaneApi {
  /** Save what is not saved; resolves true when everything is on the machine, false after a failure, a conflict or a file gone. */
  flush: () => Promise<boolean>;
  /** The live refresh saw a change of the file. */
  externalChange: (stat: { size: number; mtimeMs: number } | null) => void;
}

interface Props {
  ref: Ref<EditPaneApi>;
  runnerId: string;
  path: string;
  sessionId: string | undefined;
  text: string;
  mtimeMs: number | null;
  onStatus: (status: EditStatus, errorText: string) => void;
}

export function EditPane({ ref, runnerId, path, sessionId, text, mtimeMs, onStatus }: Props) {
  const t = useT();
  const ed = useFileEditor({ runnerId, path, sessionId, text, mtimeMs });
  const { status, errorText, flush, isSaved, externalChange } = ed;
  useImperativeHandle(ref, () => ({ flush: () => flush().then(isSaved), externalChange }), [flush, isSaved, externalChange]);
  useEffect(() => onStatus(status, errorText), [status, errorText, onStatus]);

  return (
    <div className="fx-edit-wrap">
      {status === 'conflict' ? (
        <div className="fx-edit-bar warn" role="alert" data-testid="edit-conflict">
          <div className="msg">
            <b>{t('files.edit.conflict')}</b>
            <span>{t('files.edit.conflictHint')}</span>
          </div>
          <button type="button" className="btn sm" onClick={() => void ed.loadFromMachine()}>
            {t('files.edit.loadMachine')}
          </button>
          <button type="button" className="btn sm" onClick={() => void ed.overwrite()}>
            {t('files.edit.overwrite')}
          </button>
        </div>
      ) : null}
      {status === 'gone' ? (
        <div className="fx-edit-bar bad" role="alert" data-testid="edit-gone">
          <div className="msg">
            <b>{t('files.edit.gone')}</b>
          </div>
        </div>
      ) : null}
      {status === 'error' ? (
        <div className="fx-edit-bar bad" role="alert" data-testid="edit-error">
          <div className="msg">
            <b>{t('files.edit.failed', { reason: errorText })}</b>
          </div>
          <button type="button" className="btn sm" onClick={ed.retry}>
            {t('files.edit.retry')}
          </button>
        </div>
      ) : null}
      <Suspense fallback={<div className="fx-note-center">{t('files.edit.loading')}</div>}>
        <FileEditor path={path} initialText={ed.initialText} label={baseName(path)} bind={ed.bind} onChange={ed.changed} onFlush={() => void flush()} />
      </Suspense>
    </div>
  );
}
