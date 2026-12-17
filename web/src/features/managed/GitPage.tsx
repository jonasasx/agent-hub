/**
 * «Настройки → Git» and «Настройки → Git-хосты» (change compute-providers, design D8, D9; specs git-credentials, workspace-repos).
 * «Git»: every host of the hub with the credential of the user — «Войти через GitLab» (OAuth, a `gitlab` host with an application),
 * «Указать токен» (the personal token and the user name of the host), «Выйти»; the states «Нужно войти заново» and «git получил отказ»;
 * the home repository (remote and an optional folder). «Git-хосты» (admin): the hosts, their kind, the OAuth application (the secret is
 * stored encrypted and shown as «задано») and the address to register it with («Скопировать»). UI review 1: a host with an error shows one sign
 * (the dot and one banner) and its main action as `primary`; «Выйти» is not red and says what it changes before it signs out; inline
 * confirmations are groups with a live region; dates go through `fmt.when`.
 * API: GET /api/git/hosts, GET /api/git/credentials, PUT/DELETE /api/git/credentials/:hostId, GET /git/oauth/start?hostId,
 * GET/PUT /api/preferences/home-repo; admin: POST /api/git/hosts, PATCH/DELETE /api/git/hosts/:id.
 */
import { Fragment, useCallback, useEffect, useId, useState } from 'react';
import { ApiError } from '../../api/client';
import { GIT_DEFAULT_SCOPES, checkRepoFolderName, gitRemoteFolder, normalizeGitRemote, type GitCredentialView, type GitHostKind, type GitHostView, type HomeRepoView } from '../../api/types';
import { fmt, useT } from '../../i18n';
import { useStore } from '../../store';
import { copyText } from '../machines/machines';
import { errorText, gitOAuthStartUrl, managedApi } from './managedApi';

type Load<T> = { kind: 'loading' } | { kind: 'error' } | { kind: 'ok'; data: T };

export function GitPage() {
  const t = useT();
  const [load, setLoad] = useState<Load<{ hosts: GitHostView[]; creds: GitCredentialView[] }>>({ kind: 'loading' });
  const fetchAll = useCallback(() => {
    Promise.all([managedApi.gitHosts(), managedApi.gitCredentials()])
      .then(([h, c]) => setLoad({ kind: 'ok', data: { hosts: h.hosts, creds: c.credentials } }))
      .catch(() => setLoad({ kind: 'error' }));
  }, []);
  useEffect(fetchAll, [fetchAll]);
  return (
    <>
      <section aria-labelledby="set-git">
        <h2 id="set-git">{t('git.title')}</h2>
        <p className="hint">{t('git.hint')}</p>
        {load.kind === 'loading' && (
          <p className="hint" role="status">
            <span className="spinner" aria-hidden="true" /> {t('settings.common.loading')}
          </p>
        )}
        {load.kind === 'error' && (
          <div className="err-box" role="alert">
            {t('git.loadError')}{' '}
            <button type="button" className="btn" onClick={fetchAll}>
              {t('settings.common.retry')}
            </button>
          </div>
        )}
        {load.kind === 'ok' && !load.data.hosts.length && <p className="empty-note">{t('git.noHosts')}</p>}
        {load.kind === 'ok' && load.data.hosts.length > 0 && (
          <ul className="mcards">
            {load.data.hosts.map(h => (
              <HostCard key={h.id} host={h} cred={load.data.creds.find(c => c.hostId === h.id) ?? null} onChanged={fetchAll} />
            ))}
          </ul>
        )}
      </section>
      <HomeRepo />
    </>
  );
}

function credState(c: GitCredentialView, t: ReturnType<typeof useT>): { text: string; cls: string } {
  if (c.state === 'relogin') return { text: t('git.state.relogin'), cls: 'bad' };
  if (c.state === 'rejected') return { text: t('git.state.rejected'), cls: 'warn' };
  return { text: t('git.state.ok'), cls: 'ok' };
}

function HostCard({ host, cred, onChanged }: { host: GitHostView; cred: GitCredentialView | null; onChanged: () => void }) {
  const t = useT();
  const id = useId();
  const [form, setForm] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const oauth = host.kind === 'gitlab' && !!host.oauthClientId;
  const st = cred ? credState(cred, t) : null;
  // the main action: sign in when there is no working credential — OAuth where the host has it, else the token
  const needed = !cred || cred.state !== 'ok';
  const signOut = async () => {
    setBusy(true);
    setErr(null);
    try {
      await managedApi.deleteGitCredential(host.id);
      setLeaving(false);
      onChanged();
    } catch (e) {
      setErr(errorText(e, t('git.signOutFailed')));
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="mcard" aria-label={host.host}>
      <div className="mc-head">
        <span className={`dot ${st?.cls ?? ''}`} aria-hidden="true" />
        <h3 className="mc-name">{host.host}</h3>
        <span className="tag">{host.kind === 'gitlab' ? t('git.kind.gitlab') : t('git.kind.token')}</span>
        {/* one sign of an error: the dot and the banner below; the tag only says that the sign-in works */}
        {cred?.state === 'ok' && st && <span className={`tag ${st.cls}`}>{st.text}</span>}
        {!cred && <span className="mc-status">{t('git.notSignedIn')}</span>}
      </div>
      {cred && (
        <dl className="mc-facts">
          <div>
            <dt>{t('git.user')}</dt>
            <dd>{cred.username}</dd>
          </div>
          <div>
            <dt>{t('git.via')}</dt>
            <dd>{cred.kind === 'oauth' ? t('git.via.oauth') : t('git.via.token')}</dd>
          </div>
          <div>
            <dt>{t('git.signedInAt')}</dt>
            <dd>{fmt.when(cred.createdAt)}</dd>
          </div>
          <div>
            <dt>{t('git.lastUsed')}</dt>
            <dd>{cred.lastUsedAt ? fmt.when(cred.lastUsedAt) : t('git.never')}</dd>
          </div>
        </dl>
      )}
      {cred?.state === 'relogin' && (
        <div className="banner warn inline-warn" role="status">
          <div className="b-text">
            <b>{t('git.state.relogin')}</b> {t('git.reloginBody')}
          </div>
        </div>
      )}
      {cred?.state === 'rejected' && (
        <div className="banner warn inline-warn" role="status">
          <div className="b-text">
            <b>{t('git.state.rejected')}</b> {t('git.rejectedBody', { date: cred.rejectedAt ? fmt.when(cred.rejectedAt) : '—' })}
          </div>
        </div>
      )}
      {form && (
        <TokenForm
          host={host}
          username={cred?.username ?? ''}
          onDone={saved => {
            setForm(false);
            if (saved) onChanged();
          }}
        />
      )}
      {err && (
        <div className="err-box" role="alert">
          {err}
        </div>
      )}
      {leaving && cred && (
        <div
          className="banner inline-warn mg-confirm"
          role="group"
          aria-labelledby={`${id}-so`}
          onKeyDown={e => {
            if (e.key !== 'Escape') return;
            e.stopPropagation();
            setLeaving(false);
          }}
        >
          <div className="b-text" id={`${id}-so`} aria-live="polite">
            <b>{t('git.signOutConfirm', { host: host.host })}</b> {t('git.signOutBody')}
          </div>
          <button type="button" className="btn ghost" autoFocus onClick={() => setLeaving(false)}>
            {t('managed.cancel')}
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => void signOut()}>
            {t('git.signOut')}
          </button>
        </div>
      )}
      {!form && !leaving && (
        <div className="mc-actions">
          {oauth && (
            <a className={`btn${needed ? ' primary' : ''}`} href={gitOAuthStartUrl(host.id)}>
              {cred ? t('git.reLogin') : t('git.login')}
            </a>
          )}
          <button type="button" className={`btn${!oauth && needed ? ' primary' : ''}`} onClick={() => setForm(true)}>
            {t('git.setToken')}
          </button>
          {cred && (
            <button type="button" className="btn ghost" disabled={busy} onClick={() => setLeaving(true)}>
              {t('git.signOut')}
            </button>
          )}
        </div>
      )}
    </li>
  );
}

function TokenForm({ host, username, onDone }: { host: GitHostView; username: string; onDone: (saved: boolean) => void }) {
  const t = useT();
  const id = useId();
  const [user, setUser] = useState(username);
  const [token, setToken] = useState('');
  const [errors, setErrors] = useState<{ user?: string; token?: string; form?: string }>({});
  const [busy, setBusy] = useState(false);
  const save = async (e: { preventDefault(): void }) => {
    e.preventDefault();
    const found = { ...(user.trim() ? {} : { user: t('managed.form.required') }), ...(token.trim() ? {} : { token: t('managed.form.required') }) };
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    try {
      await managedApi.putGitToken(host.id, { username: user.trim(), token: token.trim() });
      onDone(true);
    } catch (err) {
      setErrors({ form: err instanceof ApiError && err.code === 'encryption_key_missing' ? t('hub.managed.encryptionKeyMissing') : errorText(err, t('git.tokenFailed')) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="git-token" noValidate onSubmit={e => void save(e)} aria-label={t('git.tokenFor', { host: host.host })}>
      <div className="field">
        <label htmlFor={`${id}-u`}>{t('git.user')}</label>
        <input id={`${id}-u`} className="input" autoComplete="username" value={user} onChange={e => setUser(e.target.value)} aria-invalid={!!errors.user || undefined} autoFocus />
        {errors.user && (
          <span className="field-error" role="alert">
            {errors.user}
          </span>
        )}
      </div>
      <div className="field">
        <label htmlFor={`${id}-t`}>{t('git.token')}</label>
        <input id={`${id}-t`} className="input" type="password" autoComplete="new-password" value={token} onChange={e => setToken(e.target.value)} aria-invalid={!!errors.token || undefined} />
        <span className={errors.token ? 'field-error' : 'hint'} role={errors.token ? 'alert' : undefined}>
          {errors.token ?? t('git.tokenHint')}
        </span>
      </div>
      {errors.form && (
        <div className="err-box" role="alert">
          {errors.form}
        </div>
      )}
      <div className="mc-actions">
        <button type="submit" className="btn primary" disabled={busy}>
          {t('managed.save')}
        </button>
        <button type="button" className="btn ghost" onClick={() => onDone(false)}>
          {t('managed.cancel')}
        </button>
      </div>
    </form>
  );
}

/** «Домашний репозиторий» (spec workspace-repos «Домашний репозиторий пользователя»). */
function HomeRepo() {
  const t = useT();
  const id = useId();
  const [view, setView] = useState<HomeRepoView | null>(null);
  const [failed, setFailed] = useState(false);
  const [remote, setRemote] = useState('');
  const [folder, setFolder] = useState('');
  const [errors, setErrors] = useState<{ remote?: string; folder?: string; form?: string }>({});
  const [busy, setBusy] = useState(false);
  const fill = (v: HomeRepoView) => {
    setView(v);
    setRemote(v.remote ?? '');
    setFolder(v.folder && v.remote && gitRemoteFolder(v.remote) === v.folder ? '' : (v.folder ?? ''));
  };
  useEffect(() => {
    managedApi
      .homeRepo()
      .then(fill)
      .catch(() => setFailed(true));
  }, []);
  const save = async (next: { remote: string | null; folder?: string | null }) => {
    setBusy(true);
    setErrors({});
    try {
      fill(await managedApi.setHomeRepo(next));
      useStore.getState().pushToast({ title: t('git.home.saved'), text: next.remote ?? t('git.home.removedText'), color: 'var(--ok)' });
    } catch (err) {
      setErrors({ form: errorText(err, t('git.home.saveFailed')) });
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: { preventDefault(): void }) => {
    e.preventDefault();
    const r = remote.trim();
    const f = folder.trim();
    const found: { remote?: string; folder?: string } = {};
    let normalized = '';
    if (!r) found.remote = t('managed.form.required');
    else {
      try {
        normalized = normalizeGitRemote(r);
      } catch {
        found.remote = t('git.home.remoteInvalid');
      }
    }
    if (f) {
      try {
        checkRepoFolderName(f);
      } catch {
        found.folder = t('git.home.folderInvalid');
      }
    }
    setErrors(found);
    if (Object.keys(found).length) return;
    void save({ remote: normalized, folder: f || null });
  };
  const guessed = (() => {
    try {
      return remote.trim() ? gitRemoteFolder(normalizeGitRemote(remote.trim())) : null;
    } catch {
      return null;
    }
  })();
  return (
    <section aria-labelledby="set-home-repo" className="git-home">
      <h2 id="set-home-repo">{t('git.home.title')}</h2>
      <p className="hint">{t('git.home.hint')}</p>
      {failed && (
        <div className="err-box" role="alert">
          {t('git.home.loadError')}
        </div>
      )}
      {!failed && !view && (
        <p className="hint" role="status">
          <span className="spinner" aria-hidden="true" /> {t('settings.common.loading')}
        </p>
      )}
      {view && (
        <form className="git-home-form" noValidate onSubmit={submit}>
          <div className="field">
            <label htmlFor={`${id}-r`}>{t('git.home.remote')}</label>
            <input
              id={`${id}-r`}
              className="input"
              placeholder="https://gitlab.example.com/alice/notes.git"
              value={remote}
              onChange={e => setRemote(e.target.value)}
              aria-invalid={!!errors.remote || undefined}
              aria-describedby={`${id}-r-h`}
            />
            <span className={errors.remote ? 'field-error' : 'hint'} id={`${id}-r-h`} role={errors.remote ? 'alert' : undefined}>
              {errors.remote ?? t('git.home.remoteHint')}
            </span>
          </div>
          <div className="field">
            <label htmlFor={`${id}-f`}>{t('git.home.folder')}</label>
            <input
              id={`${id}-f`}
              className="input"
              placeholder={guessed ?? 'notes'}
              value={folder}
              onChange={e => setFolder(e.target.value)}
              aria-invalid={!!errors.folder || undefined}
              aria-describedby={`${id}-f-h`}
            />
            <span className={errors.folder ? 'field-error' : 'hint'} id={`${id}-f-h`} role={errors.folder ? 'alert' : undefined}>
              {errors.folder ?? t('git.home.folderHint', { folder: `~/${folder.trim() || guessed || '…'}` })}
            </span>
          </div>
          {errors.form && (
            <div className="err-box" role="alert">
              {errors.form}
            </div>
          )}
          <div className="mc-actions">
            <button type="submit" className="btn primary" disabled={busy}>
              {t('managed.save')}
            </button>
            {view.remote && (
              <button type="button" className="btn ghost" disabled={busy} title={t('git.home.removeHint')} onClick={() => void save({ remote: null })}>
                {t('git.home.remove')}
              </button>
            )}
          </div>
        </form>
      )}
    </section>
  );
}

// ---------- «Git-хосты» (admin) ----------

export function GitHostsPage() {
  const t = useT();
  const [load, setLoad] = useState<Load<GitHostView[]>>({ kind: 'loading' });
  const [editing, setEditing] = useState<GitHostView | 'new' | null>(null);
  const fetchAll = useCallback(() => {
    managedApi
      .gitHosts()
      .then(r => setLoad({ kind: 'ok', data: r.hosts }))
      .catch(() => setLoad({ kind: 'error' }));
  }, []);
  useEffect(fetchAll, [fetchAll]);
  return (
    <section aria-labelledby="set-git-hosts">
      <div className="set-head">
        <h2 id="set-git-hosts">{t('git.hosts.title')}</h2>
        {editing !== 'new' && (
          <button type="button" className="btn primary" onClick={() => setEditing('new')}>
            {t('git.hosts.add')}
          </button>
        )}
      </div>
      <p className="hint">{t('git.hosts.hint')}</p>
      {editing === 'new' && (
        <HostForm
          host={null}
          onDone={saved => {
            setEditing(null);
            if (saved) fetchAll();
          }}
        />
      )}
      {load.kind === 'loading' && (
        <p className="hint" role="status">
          <span className="spinner" aria-hidden="true" /> {t('settings.common.loading')}
        </p>
      )}
      {load.kind === 'error' && (
        <div className="err-box" role="alert">
          {t('git.loadError')}{' '}
          <button type="button" className="btn" onClick={fetchAll}>
            {t('settings.common.retry')}
          </button>
        </div>
      )}
      {load.kind === 'ok' && !load.data.length && editing !== 'new' && <p className="empty-note">{t('git.hosts.empty')}</p>}
      {load.kind === 'ok' && load.data.length > 0 && (
        <ul className="mcards">
          {load.data.map(h =>
            editing !== 'new' && editing?.id === h.id ? (
              <li key={h.id} className="mcard" aria-label={h.host}>
                <HostForm
                  host={h}
                  onDone={saved => {
                    setEditing(null);
                    if (saved) fetchAll();
                  }}
                />
              </li>
            ) : (
              <AdminHostCard key={h.id} host={h} onEdit={() => setEditing(h)} onChanged={fetchAll} />
            ),
          )}
        </ul>
      )}
    </section>
  );
}

/** The address to register the OAuth application with: breaks after «/», «Скопировать» inside its box on the right. */
function RedirectAddress({ uri }: { uri: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  return (
    <span className="git-redirect-row">
      {/* design re-review 3, N3: the address breaks only after «/» (<wbr>); a part longer than the line wraps anywhere as a fallback */}
      <code className="mono git-redirect">
        {uri.split(/(?<=\/)/).map((part, i) => (
          <Fragment key={i}>
            {i > 0 && <wbr />}
            {part}
          </Fragment>
        ))}
      </code>
      <button
        type="button"
        className="btn"
        onClick={() =>
          void copyText(uri).then(ok => {
            setCopied(ok);
            if (ok) setTimeout(() => setCopied(false), 2000);
          })
        }
      >
        {copied ? t('git.hosts.copied') : t('git.hosts.copy')}
      </button>
      <span className="sr-only" aria-live="polite">
        {copied ? t('git.hosts.copied') : ''}
      </span>
    </span>
  );
}

function AdminHostCard({ host, onEdit, onChanged }: { host: GitHostView; onEdit: () => void; onChanged: () => void }) {
  const t = useT();
  const id = useId();
  const [confirm, setConfirm] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const remove = async () => {
    setErr(null);
    try {
      await managedApi.deleteGitHost(host.id);
      setConfirm(false);
      onChanged();
    } catch (e) {
      setErr(errorText(e, t('git.hosts.deleteFailed')));
    }
  };
  return (
    <li className="mcard" aria-label={host.host}>
      <div className="mc-head">
        <h3 className="mc-name">{host.host}</h3>
        <span className="tag">{host.kind === 'gitlab' ? t('git.kind.gitlab') : t('git.kind.token')}</span>
      </div>
      {host.kind === 'gitlab' && (
        <dl className="mc-facts">
          <div>
            <dt>{t('git.hosts.clientId')}</dt>
            <dd>{host.oauthClientId ?? '—'}</dd>
          </div>
          <div>
            <dt>{t('git.hosts.secret')}</dt>
            <dd>{host.hasSecret ? <span className="tag ok">{t('managed.form.secretSet')}</span> : '—'}</dd>
          </div>
          <div>
            <dt>{t('git.hosts.scopes')}</dt>
            <dd>{host.scopes}</dd>
          </div>
          <div className="mg-wide">
            <dt>{t('git.hosts.redirect')}</dt>
            <dd>
              <RedirectAddress uri={host.redirectUri} />
            </dd>
          </div>
        </dl>
      )}
      {confirm && (
        <div
          className="banner warn inline-warn mg-confirm"
          role="group"
          aria-labelledby={`${id}-dq`}
          onKeyDown={e => {
            if (e.key !== 'Escape') return;
            e.stopPropagation();
            setConfirm(false);
          }}
        >
          <div className="b-text" id={`${id}-dq`} aria-live="polite">
            <b>{t('git.hosts.deleteConfirm', { host: host.host })}</b> {t('git.hosts.deleteBody')}
          </div>
          <button type="button" className="btn ghost" autoFocus onClick={() => setConfirm(false)}>
            {t('managed.cancel')}
          </button>
          <button type="button" className="btn danger" onClick={() => void remove()}>
            {t('git.hosts.delete')}
          </button>
        </div>
      )}
      {err && (
        <div className="err-box" role="alert">
          {err}
        </div>
      )}
      {!confirm && (
        <div className="mc-actions">
          <button type="button" className="btn" onClick={onEdit}>
            {t('managed.pool.edit')}
          </button>
          <button type="button" className="btn ghost danger-text mg-push" onClick={() => setConfirm(true)}>
            {t('git.hosts.delete')}
          </button>
        </div>
      )}
    </li>
  );
}

function HostForm({ host, onDone }: { host: GitHostView | null; onDone: (saved: boolean) => void }) {
  const t = useT();
  const id = useId();
  const [name, setName] = useState(host?.host ?? '');
  const [kind, setKind] = useState<GitHostKind>(host?.kind ?? 'gitlab');
  const [clientId, setClientId] = useState(host?.oauthClientId ?? '');
  const [secret, setSecret] = useState('');
  const [scopes, setScopes] = useState(host?.scopes ?? GIT_DEFAULT_SCOPES);
  const [errors, setErrors] = useState<{ host?: string; clientId?: string; secret?: string; form?: string }>({});
  const [busy, setBusy] = useState(false);
  const redirect = host?.redirectUri ?? `${window.location.origin}/git/oauth/callback`;
  const save = async (e: { preventDefault(): void }) => {
    e.preventDefault();
    const h = name
      .trim()
      .replace(/^https?:\/\//i, '')
      .replace(/\/+$/, '');
    const found: typeof errors = {};
    if (!/^[a-z0-9.-]+(:\d+)?$/i.test(h)) found.host = t('git.hosts.hostInvalid');
    if (kind === 'gitlab' && !clientId.trim()) found.clientId = t('managed.form.required');
    if (kind === 'gitlab' && !secret && !host?.hasSecret) found.secret = t('managed.form.required');
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    const body = {
      host: h,
      kind,
      ...(kind === 'gitlab' ? { oauthClientId: clientId.trim(), scopes: scopes.trim() || GIT_DEFAULT_SCOPES, ...(secret ? { oauthSecret: secret } : {}) } : { oauthClientId: null }),
    };
    try {
      // the host and its kind are fixed once the host exists (PATCH takes only the OAuth application)
      if (host)
        await managedApi.patchGitHost(host.id, kind === 'gitlab' ? { oauthClientId: clientId.trim(), scopes: scopes.trim() || GIT_DEFAULT_SCOPES, ...(secret ? { oauthSecret: secret } : {}) } : {});
      else await managedApi.createGitHost(body);
      onDone(true);
    } catch (err) {
      setErrors({ form: err instanceof ApiError && err.code === 'encryption_key_missing' ? t('hub.managed.encryptionKeyMissing') : errorText(err, t('git.hosts.saveFailed')) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="git-host-form" noValidate onSubmit={e => void save(e)} aria-label={host ? t('git.hosts.editLabel', { host: host.host }) : t('git.hosts.add')}>
      <div className="field">
        <label htmlFor={`${id}-h`}>{t('git.hosts.host')}</label>
        <input
          id={`${id}-h`}
          className="input"
          placeholder="gitlab.example.com"
          value={name}
          onChange={e => setName(e.target.value)}
          aria-invalid={!!errors.host || undefined}
          readOnly={!!host}
          autoFocus={!host}
        />
        {errors.host && (
          <span className="field-error" role="alert">
            {errors.host}
          </span>
        )}
      </div>
      <div className="field">
        <label htmlFor={`${id}-k`}>{t('git.hosts.kind')}</label>
        <select id={`${id}-k`} className="input" value={kind} onChange={e => setKind(e.target.value as GitHostKind)} disabled={!!host}>
          <option value="gitlab">{t('git.kind.gitlab')}</option>
          <option value="token">{t('git.kind.token')}</option>
        </select>
      </div>
      {kind === 'gitlab' && (
        <>
          <div className="field">
            <span className="lbl">{t('git.hosts.redirect')}</span>
            <RedirectAddress uri={redirect} />
            <span className="hint">{t('git.hosts.redirectHint')}</span>
          </div>
          <div className="field">
            <label htmlFor={`${id}-c`}>{t('git.hosts.clientId')}</label>
            <input id={`${id}-c`} className="input" value={clientId} onChange={e => setClientId(e.target.value)} aria-invalid={!!errors.clientId || undefined} />
            {errors.clientId && (
              <span className="field-error" role="alert">
                {errors.clientId}
              </span>
            )}
          </div>
          <div className="field">
            <label htmlFor={`${id}-s`}>
              {t('git.hosts.secret')}
              {host?.hasSecret && <span className="tag ok">{t('managed.form.secretSet')}</span>}
            </label>
            <input
              id={`${id}-s`}
              className="input"
              type="password"
              autoComplete="new-password"
              placeholder={host?.hasSecret ? t('managed.form.secretPlaceholder') : ''}
              value={secret}
              onChange={e => setSecret(e.target.value)}
              aria-invalid={!!errors.secret || undefined}
            />
            <span className={errors.secret ? 'field-error' : 'hint'} role={errors.secret ? 'alert' : undefined}>
              {errors.secret ?? (host?.hasSecret ? t('managed.form.secretKeep') : '')}
            </span>
          </div>
          <div className="field">
            <label htmlFor={`${id}-sc`}>{t('git.hosts.scopes')}</label>
            <input id={`${id}-sc`} className="input" value={scopes} onChange={e => setScopes(e.target.value)} />
          </div>
        </>
      )}
      {errors.form && (
        <div className="err-box" role="alert">
          {errors.form}
        </div>
      )}
      <div className="mc-actions">
        <button type="submit" className="btn primary" disabled={busy}>
          {t('managed.save')}
        </button>
        <button type="button" className="btn ghost" onClick={() => onDone(false)}>
          {t('managed.cancel')}
        </button>
      </div>
    </form>
  );
}
