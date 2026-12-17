/**
 * The viewer of a file tab (change tool-windows-file-explorer, tasks 6.5/6.6/6.8). Markup after
 * docs/prototypes/file-explorer.html (`fileView`): breadcrumbs, the meta, the tools of the class, «В дереве», «@ В сообщение»,
 * copy, «Скачать» (change file-download), «Правка» with autosave (change file-editing) or «только чтение». The file is shown by its class:
 * picture, PDF (a lazy chunk), Markdown, text; the binary class, a file over the limit, an offline machine and the errors have their own states.
 * The edit mode keeps its pane mounted whatever the machine does (the text is never dropped) and survives a switch of tabs.
 * Requirement (file-explorer): Просмотрщик; Крошки и действия над файлом; Машина не в сети и ошибки; Скачивание файла.
 * Requirement (file-editing): Режим правки текстового файла; Автосохранение; Конфликт с изменением на машине.
 */
import { lazy, Suspense, useCallback, useMemo, useRef, useState } from 'react';
import { useT } from '../../i18n';
import { useStore } from '../../store';
import { formatBytes } from '../images/format';
import { parseFileTabId } from '../layout/layout';
import { Breadcrumbs } from './Breadcrumbs';
import { copyPath, insertMention, revealInTree } from './fileActions';
import { ICON_COPY, ICON_FOLDER_BTN, nameKind } from './fileIcons';
import { EditPane, type EditPaneApi } from './EditPane';
import { DownloadButton, HtmlView, ImageView, MarkdownView, TextView, TooLarge, Unsupported, ViewerEmpty, type DownloadTarget, type ImageZoom } from './fileViews';
import { useFiles } from './filesStore';
import { baseName } from './paths';
import { runnerSupportsDownload, runnerSupportsWrite } from './source';
import type { EditStatus } from './useFileEditor';
import { useFileContent } from './useFileContent';
import { useFileWatch } from './useFileWatch';
import { useLastSessionId } from './useSource';

const PdfView = lazy(() => import('./PdfView'));

const ZOOMS: Array<[ImageZoom, 'files.viewer.fit' | 'files.viewer.zoom100' | 'files.viewer.zoom200']> = [
  ['fit', 'files.viewer.fit'],
  ['1', 'files.viewer.zoom100'],
  ['2', 'files.viewer.zoom200'],
];
const PDF_STEP = 0.2;

/** Tabs in the edit mode: a hidden tab is not mounted, the mode comes back with it. */
const editingTabs = new Set<string>();

/** Tests start with no tab in the edit mode. */
export function resetEditingTabs(): void {
  editingTabs.clear();
}

const SAVE_LABEL: Record<Exclude<EditStatus, 'error' | 'conflict' | 'gone'>, 'files.edit.saved' | 'files.edit.dirty' | 'files.edit.saving'> = {
  saved: 'files.edit.saved',
  dirty: 'files.edit.dirty',
  saving: 'files.edit.saving',
};

export function FileViewer({ tabId }: { tabId: string }) {
  const t = useT();
  const ref = parseFileTabId(tabId);
  if (!ref) return <ViewerEmpty big={t('files.error.fileNotFound')} />;
  return <Viewer tabId={tabId} runnerId={ref.runnerId} path={ref.path} />;
}

function Viewer({ tabId, runnerId, path }: { tabId: string; runnerId: string; path: string }) {
  const t = useT();
  const runner = useStore(s => s.runners.find(r => r.id === runnerId));
  const phone = useStore(s => s.device === 'phone');
  const sessionId = useFiles(s => s.tabSession[tabId]);
  const outdated = useFiles(s => !!s.outdated[runnerId]);
  const session = useStore(s => (sessionId ? s.sessions[sessionId] : undefined));
  const lastSession = useLastSessionId();
  const target = useStore(st => (lastSession ? st.sessions[lastSession]?.title : undefined));
  const online = !!runner?.online;
  const { state, reload, refresh, version, mtimeMs, stale, imageFailed } = useFileContent(runnerId, path, sessionId, online);
  // the edit mode starts from the text and the mtime on the screen and keeps them while it lasts (change file-editing)
  const [edit, setEdit] = useState<{ text: string; mtimeMs: number | null } | null>(null);
  const [save, setSave] = useState<{ status: EditStatus; error: string }>({ status: 'saved', error: '' });
  const editApi = useRef<EditPaneApi>(null);
  const canWrite = online && !!runner && runnerSupportsWrite(runner, { [runnerId]: outdated });
  const editable = state.status === 'text';
  if (!edit && editable && editingTabs.has(tabId)) setEdit({ text: state.text, mtimeMs });
  const startEdit = () => {
    if (state.status !== 'text') return;
    editingTabs.add(tabId);
    setSave({ status: 'saved', error: '' });
    setEdit({ text: state.text, mtimeMs });
  };
  const finishEdit = async () => {
    // the mode stays while the text is not on the machine: a failed save, a conflict or a file gone keep the editor and its text
    if (editApi.current && !(await editApi.current.flush())) return;
    editingTabs.delete(tabId);
    setEdit(null);
    refresh();
  };
  const onSaveStatus = useCallback((status: EditStatus, error: string) => setSave({ status, error }), []);
  // the file changed on the machine: show the new content in place (change file-live-refresh); in the edit mode the editor decides
  const onWatch = useCallback(
    (stat: { size: number; mtimeMs: number } | null) => {
      if (editApi.current) editApi.current.externalChange(stat);
      else refresh();
    },
    [refresh],
  );
  const watching = online && state.status !== 'loading' && state.status !== 'offline';
  useFileWatch({
    runnerId,
    path,
    sessionId,
    enabled: watching && runner !== undefined && runnerSupportsDownload(runner, { [runnerId]: outdated }),
    baseline: mtimeMs,
    changeOnFirst: state.status === 'error',
    stale,
    onChange: onWatch,
  });
  const [md, setMd] = useState<'r' | 's'>('r');
  const [zoom, setZoom] = useState<ImageZoom>('fit');
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [pz, setPz] = useState(1);
  const [pages, setPages] = useState(0);
  const [page, setPage] = useState(1);
  const name = baseName(path);
  const home = runner?.homeDir ?? null;
  // pictures of a document come from the folder of its session, else from the home folder of the machine
  const root = (sessionId ? session?.cwd : null) ?? home;
  const machineName = runner?.name ?? runnerId;
  const onPages = useCallback((n: number) => setPages(n), []);
  const onPage = useCallback((n: number) => setPage(n), []);
  // the agent sends HTML as text; the viewer tells it by the extension (change file-viewer-html, D1)
  const html = state.status === 'text' && state.kind === 'text' && nameKind(path) === 'html';
  const download: DownloadTarget = { runnerId, path, sessionId, machineName, supported: !!runner && runnerSupportsDownload(runner, { [runnerId]: outdated }) };

  const meta = useMemo(() => {
    if (state.status === 'image') return [natural ? `${natural.w}×${natural.h}` : null, state.size ? formatBytes(state.size) : null].filter(Boolean).join(' · ');
    if (state.status === 'pdf') return `${pages ? `${t('files.viewer.pages', { count: pages })} · ` : ''}${formatBytes(state.size)}`;
    if (state.status === 'text') return `${formatBytes(state.size)} · ${state.kind === 'markdown' ? 'Markdown' : html ? 'HTML' : t('files.viewer.text')}`;
    return '';
  }, [state, natural, pages, html, t]);

  const tools: React.ReactNode[] = [];
  if (edit) {
    tools.push(
      <span
        key="save"
        className={`fx-save${save.status === 'dirty' ? ' dirty' : ''}${save.status === 'error' || save.status === 'conflict' || save.status === 'gone' ? ' bad' : ''}`}
        aria-live="polite"
        data-testid="save-state"
      >
        {save.status === 'error'
          ? t('files.edit.failed', { reason: save.error })
          : save.status === 'conflict'
            ? t('files.edit.conflict')
            : save.status === 'gone'
              ? t('files.error.fileNotFound')
              : t(SAVE_LABEL[save.status])}
      </span>,
      <button key="done" type="button" className="btn sm primary" data-testid="edit-done" onClick={() => void finishEdit()}>
        {t('files.edit.done')}
      </button>,
    );
  } else if (editable) {
    const title = canWrite ? t('files.edit.editTitle') : t('files.edit.outdated', { machine: machineName });
    tools.push(
      <button key="edit" type="button" className="btn sm" title={title} aria-label={title} disabled={!canWrite} data-testid="edit-start" onClick={startEdit}>
        {t('files.edit.edit')}
      </button>,
    );
  }
  if (!edit && ((state.status === 'text' && state.kind === 'markdown') || html)) {
    tools.push(
      <span key="md" className="fx-mini-seg">
        <button type="button" className={md === 'r' ? 'on' : ''} aria-pressed={md === 'r'} onClick={() => setMd('r')}>
          {t('files.viewer.rendered')}
        </button>
        <button type="button" className={md === 's' ? 'on' : ''} aria-pressed={md === 's'} onClick={() => setMd('s')}>
          {t('files.viewer.source')}
        </button>
      </span>,
    );
  }
  if (state.status === 'image') {
    tools.push(
      <span key="img" className="fx-mini-seg">
        {ZOOMS.map(([z, label]) => (
          <button key={z} type="button" className={zoom === z ? 'on' : ''} aria-pressed={zoom === z} onClick={() => setZoom(z)}>
            {t(label)}
          </button>
        ))}
      </span>,
    );
  }
  if (state.status === 'pdf') {
    tools.push(
      <button
        key="m"
        type="button"
        className="btn sm icon ghost"
        title={t('files.viewer.smaller')}
        aria-label={t('files.viewer.smaller')}
        disabled={pz <= 0.6}
        onClick={() => setPz(Math.max(0.6, +(pz - PDF_STEP).toFixed(1)))}
      >
        −
      </button>,
      <span key="p" className="fx-pg-ind" aria-live="polite">
        {page} / {pages || '…'}
      </span>,
      <button
        key="p+"
        type="button"
        className="btn sm icon ghost"
        title={t('files.viewer.larger')}
        aria-label={t('files.viewer.larger')}
        disabled={pz >= 2}
        onClick={() => setPz(Math.min(2, +(pz + PDF_STEP).toFixed(1)))}
      >
        +
      </button>,
    );
  }

  const noSession = !lastSession;
  return (
    <div className="fx-viewer" data-testid="file-viewer">
      <div className="fx-vhead">
        <Breadcrumbs runnerId={runnerId} machineName={machineName} path={path} home={home} sessionId={sessionId} />
        {meta ? <span className="meta">{meta}</span> : null}
        <div className="fx-vtools">
          {tools}
          {tools.length ? <span className="sepv" /> : null}
          <button type="button" className="btn sm ghost opt" title={t('files.action.reveal')} aria-label={t('files.action.reveal')} onClick={() => revealInTree(runnerId, path, sessionId)}>
            {ICON_FOLDER_BTN}
            {phone ? '' : ` ${t('files.action.inTree')}`}
          </button>
          <button
            type="button"
            className="btn sm"
            disabled={noSession}
            title={noSession ? t('files.action.noSession') : t('files.action.mentionTitle', { title: target ?? '' })}
            aria-label={t('files.action.mention')}
            onClick={() => insertMention(path)}
          >
            @{phone ? '' : ` ${t('files.action.mention')}`}
          </button>
          {state.status === 'offline' ? null : <DownloadButton {...download} className={phone ? 'btn sm icon ghost' : 'btn sm ghost'} label={!phone} />}
          <button type="button" className="btn sm icon ghost opt" title={t('files.action.copyPath')} aria-label={t('files.action.copyPath')} onClick={() => void copyPath(path)}>
            {ICON_COPY}
          </button>
          {phone || (editable && canWrite) || edit ? null : <span className="ro-note opt">{t('files.viewer.readOnly')}</span>}
        </div>
      </div>
      <div className={`fx-vbody${edit ? ' editing' : ''}`} data-keep={`v:${tabId}`}>
        {edit ? <EditPane ref={editApi} runnerId={runnerId} path={path} sessionId={sessionId} text={edit.text} mtimeMs={edit.mtimeMs} onStatus={onSaveStatus} /> : renderBody()}
      </div>
    </div>
  );

  function renderBody() {
    switch (state.status) {
      case 'loading':
        return <div className="fx-note-center">{t('files.loading')}</div>;
      case 'offline':
        return <ViewerEmpty big={t('files.error.runner_offline')}>{t('files.viewer.offlineHint', { machine: machineName })}</ViewerEmpty>;
      case 'unsupported':
        return <Unsupported name={name} size={state.size} mime={state.mime} download={download} />;
      case 'toolarge':
        return <TooLarge size={state.size} limit={state.limit} download={download} />;
      case 'error':
        return (
          <ViewerEmpty
            big={state.code === 'agent_timeout' ? t('files.error.agent_timeout') : state.text}
            action={
              <button type="button" className="btn sm" onClick={reload}>
                {t('files.retry')}
              </button>
            }
          />
        );
      case 'image':
        return <ImageView key={version} runnerId={runnerId} path={path} sessionId={sessionId} name={name} zoom={zoom} natural={natural} onNatural={setNatural} onError={imageFailed} />;
      case 'pdf':
        return (
          <Suspense fallback={<div className="fx-note-center">{t('files.loading')}</div>}>
            <PdfView data={state.data} zoom={pz} onPages={onPages} onPage={onPage} />
          </Suspense>
        );
      case 'text':
        if (html) return <HtmlView text={state.text} mode={md} runnerId={runnerId} path={path} sessionId={sessionId} name={name} />;
        return state.kind === 'markdown' ? <MarkdownView text={state.text} mode={md} runnerId={runnerId} path={path} sessionId={sessionId} root={root} /> : <TextView text={state.text} />;
    }
  }
}
