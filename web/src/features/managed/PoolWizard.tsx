/**
 * «Подключить площадку» and its editing (Requirement «Площадка управляемых машин», UC-1): the provider, the form of its settings from the JSON
 * Schema, the common settings — the name of the row, the access groups, the sleep time (15–1440 min), the disk retention (1–365 days), the
 * address of the hub for the agents, the variables of the agent (secret ones are stored encrypted and shown as «задано») — «Проверить» and
 * «Сохранить». managed-machines-polish D4: «Настройки сессий» — a JSON object per provider with the capability `sessionSettings` (by the
 * descriptor: the machine may not exist yet), checked here (an object, at most 32 KiB) and by the hub (400 with the provider of the field).
 * UI review 1 (M8): the body scrolls under a fixed head and foot, the rare parts (multi-line provider settings such as a setup script,
 * the variables of the agent) are folded in `<details>` that open by themselves on an error inside, the rule of saving without a passed
 * «Проверить» is written next to the buttons. API: POST /api/managed/pools/check, POST /api/managed/pools, PATCH /api/managed/pools/:id
 * (D13); 503 encryption_key_missing, 400 invalid_request with the text of the hub.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ApiError } from '../../api/client';
import {
  POOL_DISK_RETENTION_DAYS,
  POOL_SLEEP_AFTER_MIN,
  PROVIDER_LABELS,
  SESSION_SETTINGS_PROVIDERS,
  type ManagedPoolPatch,
  type ManagedPoolView,
  type ManagedProviderView,
  type PoolAgentEnvInput,
  type PoolSessionSettings,
  type Provider,
} from '../../api/types';
import { useT } from '../../i18n';
import { useDialog } from '../ui/a11y';
import { errorText, managedApi } from './managedApi';
import { initialValues, SchemaForm, schemaConfig, schemaErrors, schemaFields, type SchemaValues } from './SchemaForm';
import { SessionSettingsSection } from './SessionSettingsSection';
import { keyNotAllowed, parseSessionSettings, sameJson, sessionSettingsMessage, takesSessionSettings } from './sessionSettings';

export { parseSessionSettings };

interface EnvRow {
  key: number;
  name: string;
  value: string;
  secret: boolean;
  /** A stored secret value: an empty field keeps it. */
  set: boolean;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The names the hub sets itself (D14): `AGENT_TOKEN`, `HUB_URL` and anything with `AGENT_HUB_`. */
export function forbiddenEnvName(name: string): boolean {
  const n = name.trim().toUpperCase();
  return n === 'AGENT_TOKEN' || n === 'HUB_URL' || n.startsWith('AGENT_HUB_');
}

/** An address of the list of users: something@something.tld, without spaces (the hub checks it again). */
const EMAIL_ADDRESS = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

/** «agents-pilot, staff» or one per line → the list; empty — everybody. */
export function parseGroups(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\s,;]+/)
        .map(g => g.trim())
        .filter(Boolean),
    ),
  ];
}

/** The text of a field of the session settings: the stored object pretty-printed, empty — the vendor's defaults. */
function settingsTexts(pool: ManagedPoolView | null): Record<Provider, string> {
  const out = {} as Record<Provider, string>;
  for (const id of SESSION_SETTINGS_PROVIDERS) {
    const v = pool?.sessionSettings?.[id];
    out[id] = v && Object.keys(v).length ? JSON.stringify(v, null, 2) : '';
  }
  return out;
}

let envSeq = 0;

/** What the rows of the variables of the agent hold, for «changed since opening»: names, values, the secret marks (the keys of the rows are not part of it). */
function envSignature(rows: EnvRow[]): string {
  return JSON.stringify(rows.map(r => [r.name.trim(), r.value, r.secret, r.set]));
}

function envRows(pool: ManagedPoolView | null): EnvRow[] {
  return (pool?.agentEnv ?? []).map(e => ({ key: ++envSeq, name: e.name, value: e.value ?? '', secret: e.secret, set: e.secret && e.set }));
}

export function PoolWizard({ providers, pool, onClose, onSaved }: { providers: ManagedProviderView[]; pool: ManagedPoolView | null; onClose: () => void; onSaved: (p: ManagedPoolView) => void }) {
  const t = useT();
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  useDialog(ref, onClose);
  const [providerId, setProviderId] = useState(pool?.providerId ?? providers[0]?.id ?? '');
  const provider = providers.find(p => p.id === providerId) ?? null;
  const fields = useMemo(() => schemaFields(provider?.settingsSchema), [provider]);
  const [values, setValues] = useState<SchemaValues>(() => initialValues(fields, provider?.settingsSchema, pool?.config ?? {}));
  const [name, setName] = useState(pool?.name ?? '');
  const [groups, setGroups] = useState((pool?.accessGroups ?? []).join(', '));
  // managed-open-access: the users admitted by address, the text for a user without access, the text about subscriptions
  const [users, setUsers] = useState((pool?.accessUsers ?? []).join(', '));
  const [accessHint, setAccessHint] = useState(pool?.accessHint ?? '');
  const [subscriptionHint, setSubscriptionHint] = useState(pool?.subscriptionHint ?? '');
  const [sleepAfter, setSleepAfter] = useState(String(pool?.sleepAfterMin ?? POOL_SLEEP_AFTER_MIN.default));
  const [retention, setRetention] = useState(String(pool?.diskRetentionDays ?? POOL_DISK_RETENTION_DAYS.default));
  const [hubUrl, setHubUrl] = useState(pool?.hubUrl ?? '');
  const [env, setEnv] = useState<EnvRow[]>(() => envRows(pool));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [check, setCheck] = useState<{ kind: 'idle' } | { kind: 'busy' } | { kind: 'ok' } | { kind: 'bad'; reason: string }>({ kind: 'idle' });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [envOpen, setEnvOpen] = useState(false);
  const [settings, setSettings] = useState<Record<Provider, string>>(() => settingsTexts(pool));
  const [settingsOpen, setSettingsOpen] = useState(() => SESSION_SETTINGS_PROVIDERS.some(id => !!pool?.sessionSettings?.[id]));
  const [focusTick, setFocusTick] = useState(0);
  /** The fields of the session settings whose error came with a save (role alert); an error of a check while typing is announced politely. */
  const [saveErrors, setSaveErrors] = useState<ReadonlySet<string>>(new Set());
  // the form as opened: a save sends only what differs, so that a change of the session settings alone does not touch the connection of the pool
  const opened = useRef<{ values: string; env: string } | null>(null);
  if (!opened.current) opened.current = { values: JSON.stringify(values), env: envSignature(env) };
  const rare = fields.filter(f => f.kind === 'textarea');
  const secretsSet = pool && pool.providerId === providerId ? pool.secretsSet : [];

  const pickProvider = (next: string) => {
    setProviderId(next);
    const p = providers.find(x => x.id === next);
    const f = schemaFields(p?.settingsSchema);
    setValues(initialValues(f, p?.settingsSchema, pool && pool.providerId === next ? pool.config : {}));
    setErrors({});
    setCheck({ kind: 'idle' });
  };

  const validate = (): Record<string, string> => {
    const found: Record<string, string> = { ...schemaErrors(fields, values, secretsSet, t) };
    if (!name.trim()) found.name = t('managed.form.required');
    const sleep = Number(sleepAfter);
    if (!Number.isInteger(sleep) || sleep < POOL_SLEEP_AFTER_MIN.min || sleep > POOL_SLEEP_AFTER_MIN.max)
      found.sleepAfter = t('managed.form.range', { min: POOL_SLEEP_AFTER_MIN.min, max: POOL_SLEEP_AFTER_MIN.max });
    const days = Number(retention);
    if (!Number.isInteger(days) || days < POOL_DISK_RETENTION_DAYS.min || days > POOL_DISK_RETENTION_DAYS.max)
      found.retention = t('managed.form.range', { min: POOL_DISK_RETENTION_DAYS.min, max: POOL_DISK_RETENTION_DAYS.max });
    if (hubUrl.trim() && !/^https?:\/\/\S+$/i.test(hubUrl.trim())) found.hubUrl = t('managed.pool.hubUrlInvalid');
    const badAddress = parseGroups(users).find(a => !EMAIL_ADDRESS.test(a));
    if (badAddress) found.users = t('managed.pool.usersInvalid', { value: badAddress });
    const seen = new Set<string>();
    for (const row of env) {
      const n = row.name.trim();
      if (!n && !row.value) continue;
      if (!ENV_NAME.test(n)) found[`env-${row.key}`] = t('managed.pool.envNameInvalid');
      else if (forbiddenEnvName(n)) found[`env-${row.key}`] = t('managed.pool.envNameForbidden', { name: n });
      else if (seen.has(n)) found[`env-${row.key}`] = t('managed.pool.envNameTwice', { name: n });
      else if (!row.value && !(row.secret && row.set)) found[`env-${row.key}`] = t('managed.form.required');
      seen.add(n);
    }
    for (const pid of SESSION_SETTINGS_PROVIDERS) {
      if (!takesSessionSettings(pid)) continue;
      const message = sessionSettingsMessage(t, settings[pid], pid);
      if (message) found[`ss-${pid}`] = message;
    }
    return found;
  };

  /** The session settings of the body: every provider with a non-empty field (a `PATCH` replaces the whole object); a provider without an allowlist sends none. */
  const sessionSettings = (): PoolSessionSettings => {
    const out: PoolSessionSettings = {};
    for (const pid of SESSION_SETTINGS_PROVIDERS) {
      if (!takesSessionSettings(pid)) continue;
      const r = parseSessionSettings(settings[pid], pid);
      if ('value' in r && r.value) out[pid] = r.value;
    }
    return out;
  };

  const setSettingError = (pid: Provider, message: string | null) => {
    setSaveErrors(keys => new Set([...keys].filter(k => k !== `ss-${pid}`)));
    setErrors(({ [`ss-${pid}`]: _old, ...rest }) => (message ? { ...rest, [`ss-${pid}`]: message } : rest));
  };

  /** The first field with an error gets the focus (a folded part opened by `unfold` is open by the time the effect runs). */
  useEffect(() => {
    if (focusTick) ref.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [focusTick]);

  /** A folded part with an error opens, so the error is seen. */
  const unfold = (found: Record<string, string>) => {
    if (rare.some(f => found[f.key])) setMoreOpen(true);
    if (Object.keys(found).some(k => k.startsWith('env-'))) setEnvOpen(true);
    if (Object.keys(found).some(k => k.startsWith('ss-'))) setSettingsOpen(true);
  };

  const runCheck = async () => {
    const found = schemaErrors(fields, values, secretsSet, t);
    setErrors(found);
    unfold(found);
    if (Object.keys(found).length || !provider) return;
    setCheck({ kind: 'busy' });
    try {
      const r = await managedApi.checkPool({ providerId, config: schemaConfig(fields, values), ...(pool ? { id: pool.id } : {}) });
      setCheck(r.ok ? { kind: 'ok' } : { kind: 'bad', reason: r.reason ?? t('managed.pool.checkFailedNoReason') });
    } catch (err) {
      setCheck({ kind: 'bad', reason: errorText(err, t('managed.pool.checkFailedNoReason')) });
    }
  };

  const save = async (e: { preventDefault(): void }) => {
    e.preventDefault();
    const found = validate();
    setErrors(found);
    setSaveErrors(new Set(Object.keys(found)));
    unfold(found);
    if (Object.keys(found).length) {
      setFocusTick(n => n + 1);
      return;
    }
    setSaving(true);
    setSaveError(null);
    const agentEnv: PoolAgentEnvInput[] = env.filter(row => row.name.trim()).map(row => ({ name: row.name.trim(), secret: row.secret, ...(row.value || !row.secret ? { value: row.value } : {}) }));
    const config = schemaConfig(fields, values);
    const nextSettings = sessionSettings();
    const hub = hubUrl.trim() || null;
    const body = {
      name: name.trim(),
      providerId,
      config,
      agentEnv,
      accessGroups: parseGroups(groups),
      accessUsers: parseGroups(users).map(a => a.toLowerCase()),
      accessHint: accessHint.trim() || null,
      subscriptionHint: subscriptionHint.trim() || null,
      sleepAfterMin: Number(sleepAfter),
      diskRetentionDays: Number(retention),
      hubUrl: hub,
      sessionSettings: nextSettings,
    };
    // a saved pool: only what changed — the connection settings are sent (and checked again by the hub) only when they changed
    const patch: ManagedPoolPatch & { providerId?: string } = {};
    if (pool) {
      // the hub refuses a change of the provider with 400, the form still says so instead of dropping the change silently
      if (providerId !== pool.providerId) patch.providerId = providerId;
      if (providerId !== pool.providerId || JSON.stringify(values) !== opened.current?.values) patch.config = config;
      if (envSignature(env) !== opened.current?.env) patch.agentEnv = agentEnv;
      if (body.name !== pool.name) patch.name = body.name;
      if (!sameJson(body.accessGroups, pool.accessGroups)) patch.accessGroups = body.accessGroups;
      if (!sameJson(body.accessUsers, pool.accessUsers ?? [])) patch.accessUsers = body.accessUsers;
      if (body.accessHint !== (pool.accessHint ?? null)) patch.accessHint = body.accessHint;
      if (body.subscriptionHint !== (pool.subscriptionHint ?? null)) patch.subscriptionHint = body.subscriptionHint;
      if (body.sleepAfterMin !== pool.sleepAfterMin) patch.sleepAfterMin = body.sleepAfterMin;
      if (body.diskRetentionDays !== pool.diskRetentionDays) patch.diskRetentionDays = body.diskRetentionDays;
      if (hub !== pool.hubUrl) patch.hubUrl = hub;
      if (!sameJson(nextSettings, pool.sessionSettings ?? {})) patch.sessionSettings = nextSettings;
    }
    try {
      const saved = pool ? await managedApi.patchPool(pool.id, patch) : await managedApi.createPool(body);
      onSaved(saved);
    } catch (err) {
      const at = err instanceof ApiError && err.code === 'invalid_request' ? err.body?.provider : undefined;
      if (err instanceof ApiError && err.code === 'encryption_key_missing') setSaveError(t('hub.managed.encryptionKeyMissing'));
      else if (typeof at === 'string' && (SESSION_SETTINGS_PROVIDERS as readonly string[]).includes(at)) {
        // the hub names the provider of the field at fault: the error goes under that field
        // 400 `{provider, key}`: the key outside the allowlist is named under the field, like the check on the client does
        const refused = err instanceof ApiError ? err.body?.key : undefined;
        const named = typeof refused === 'string' ? keyNotAllowed(at as Provider, refused) : null;
        setErrors(e => ({ ...e, [`ss-${at}`]: named ? t(named.key, named.params) : errorText(err, t('managed.pool.sessionSettingsNotObject')) }));
        setSettingsOpen(true);
        setSaveErrors(keys => new Set([...keys, `ss-${at}`]));
        setFocusTick(n => n + 1);
        setSaveError(t('managed.pool.sessionSettingsNotSaved', { provider: PROVIDER_LABELS[at as Provider] }));
      } else setSaveError(errorText(err, t('managed.pool.saveFailed')));
    } finally {
      setSaving(false);
    }
  };

  const fieldError = (key: string) =>
    errors[key] ? (
      <span className="field-error" id={`${id}-${key}-e`} role="alert">
        {errors[key]}
      </span>
    ) : null;
  const described = (key: string, hint?: boolean) => (errors[key] ? `${id}-${key}-e` : hint ? `${id}-${key}-h` : undefined);

  return createPortal(
    <div className="scrim" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className="modal pool-modal" role="dialog" aria-modal="true" aria-labelledby={`${id}-t`} ref={ref}>
        <form noValidate onSubmit={e => void save(e)}>
          <div className="modal-head">
            <h2 id={`${id}-t`}>{pool ? t('managed.pool.editTitle') : t('managed.pool.addTitle')}</h2>
            <p>{pool ? `${pool.name}. ${t('managed.pool.addHint')}` : t('managed.pool.addHint')}</p>
          </div>
          <div className="modal-body">
            <div className="field">
              <label htmlFor={`${id}-provider`}>{t('managed.pool.provider')}</label>
              <select id={`${id}-provider`} className="input" value={providerId} disabled={!!pool && pool.machineCount > 0} onChange={e => pickProvider(e.target.value)}>
                {providers.map(p => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
                {pool && !provider && <option value={pool.providerId}>{t('managed.pool.providerMissing', { id: pool.providerId })}</option>}
              </select>
            </div>
            <fieldset className="pool-set">
              <legend>{t('managed.pool.settings', { provider: provider?.label ?? providerId })}</legend>
              <SchemaForm
                fields={fields.filter(f => f.kind !== 'textarea')}
                values={values}
                errors={errors}
                secretsSet={secretsSet}
                onChange={(key, value) => {
                  setValues(v => ({ ...v, [key]: value }));
                  setCheck({ kind: 'idle' });
                }}
              />
              {rare.length > 0 && (
                <details className="pool-more" open={moreOpen} onToggle={e => setMoreOpen(e.currentTarget.open)}>
                  <summary>{t('managed.pool.more')}</summary>
                  <SchemaForm
                    fields={rare}
                    values={values}
                    errors={errors}
                    secretsSet={secretsSet}
                    onChange={(key, value) => {
                      setValues(v => ({ ...v, [key]: value }));
                      setCheck({ kind: 'idle' });
                    }}
                  />
                </details>
              )}
              <div className="pool-check">
                <button type="button" className="btn" disabled={check.kind === 'busy' || !provider} onClick={() => void runCheck()}>
                  {check.kind === 'busy' ? t('managed.pool.checking') : t('managed.pool.check')}
                </button>
                {check.kind === 'ok' && (
                  <span className="pool-check-r ok" role="status">
                    {t('managed.pool.checkOk')}
                  </span>
                )}
                {check.kind === 'bad' && (
                  <span className="pool-check-r bad" role="alert">
                    {t('managed.pool.checkFailed', { reason: check.reason })}
                  </span>
                )}
              </div>
            </fieldset>
            <fieldset className="pool-set">
              <legend>{t('managed.pool.common')}</legend>
              <div className="field">
                <label htmlFor={`${id}-name`}>{t('managed.pool.name')} *</label>
                <input
                  id={`${id}-name`}
                  className="input"
                  maxLength={64}
                  value={name}
                  onChange={e => setName(e.target.value)}
                  aria-invalid={!!errors.name || undefined}
                  aria-describedby={described('name', true)}
                />
                {fieldError('name') ?? (
                  <span className="hint" id={`${id}-name-h`}>
                    {t('managed.pool.nameHint')}
                  </span>
                )}
              </div>
              <div className="field">
                <label htmlFor={`${id}-groups`}>{t('managed.pool.groups')}</label>
                <input id={`${id}-groups`} className="input" value={groups} placeholder="agents-pilot, staff" onChange={e => setGroups(e.target.value)} aria-describedby={`${id}-groups-h`} />
                <span className="hint" id={`${id}-groups-h`}>
                  {t('managed.pool.groupsHint')}
                </span>
              </div>
              <div className="field">
                <label htmlFor={`${id}-users`}>{t('managed.pool.users')}</label>
                <input
                  id={`${id}-users`}
                  className="input"
                  value={users}
                  placeholder="anna@example.org, boris@example.org"
                  onChange={e => setUsers(e.target.value)}
                  aria-invalid={!!errors.users || undefined}
                  aria-describedby={described('users', true)}
                />
                {fieldError('users') ?? (
                  <span className="hint" id={`${id}-users-h`}>
                    {t('managed.pool.usersHint')}
                  </span>
                )}
              </div>
              <div className="field">
                <label htmlFor={`${id}-access-hint`}>{t('managed.pool.accessHint')}</label>
                <input id={`${id}-access-hint`} className="input" value={accessHint} maxLength={500} onChange={e => setAccessHint(e.target.value)} aria-describedby={`${id}-access-hint-h`} />
                <span className="hint" id={`${id}-access-hint-h`}>
                  {t('managed.pool.accessHintHelp')}
                </span>
              </div>
              <div className="field">
                <label htmlFor={`${id}-sub-hint`}>{t('managed.pool.subscriptionHint')}</label>
                <input id={`${id}-sub-hint`} className="input" value={subscriptionHint} maxLength={500} onChange={e => setSubscriptionHint(e.target.value)} aria-describedby={`${id}-sub-hint-h`} />
                <span className="hint" id={`${id}-sub-hint-h`}>
                  {t('managed.pool.subscriptionHintHelp')}
                </span>
              </div>
              <div className="pool-row">
                <div className="field">
                  <label htmlFor={`${id}-sleep`}>{t('managed.pool.sleepAfter')}</label>
                  <span className="input-unit">
                    <input
                      id={`${id}-sleep`}
                      className="input"
                      type="number"
                      inputMode="numeric"
                      min={POOL_SLEEP_AFTER_MIN.min}
                      max={POOL_SLEEP_AFTER_MIN.max}
                      value={sleepAfter}
                      onChange={e => setSleepAfter(e.target.value)}
                      aria-invalid={!!errors.sleepAfter || undefined}
                      aria-describedby={described('sleepAfter')}
                    />
                    <span aria-hidden="true">{t('managed.pool.unitMin')}</span>
                  </span>
                  {fieldError('sleepAfter')}
                </div>
                <div className="field">
                  <label htmlFor={`${id}-ret`}>{t('managed.pool.retention')}</label>
                  <span className="input-unit">
                    <input
                      id={`${id}-ret`}
                      className="input"
                      type="number"
                      inputMode="numeric"
                      min={POOL_DISK_RETENTION_DAYS.min}
                      max={POOL_DISK_RETENTION_DAYS.max}
                      value={retention}
                      onChange={e => setRetention(e.target.value)}
                      aria-invalid={!!errors.retention || undefined}
                      aria-describedby={described('retention')}
                    />
                    <span aria-hidden="true">{t('managed.pool.unitDays')}</span>
                  </span>
                  {fieldError('retention')}
                </div>
              </div>
              <div className="field">
                <label htmlFor={`${id}-hub`}>{t('managed.pool.hubUrl')}</label>
                <input
                  id={`${id}-hub`}
                  className="input"
                  value={hubUrl}
                  placeholder={window.location.origin}
                  onChange={e => setHubUrl(e.target.value)}
                  aria-invalid={!!errors.hubUrl || undefined}
                  aria-describedby={described('hubUrl', true)}
                />
                {fieldError('hubUrl') ?? (
                  <span className="hint" id={`${id}-hubUrl-h`}>
                    {t('managed.pool.hubUrlHint')}
                  </span>
                )}
              </div>
            </fieldset>
            <details className="pool-set pool-env-set" open={envOpen} onToggle={e => setEnvOpen(e.currentTarget.open)}>
              <summary>{t('managed.pool.envCount', { count: env.filter(row => row.name.trim()).length })}</summary>
              <p className="hint">{t('managed.pool.envHint')}</p>
              {env.map(row => (
                <div key={row.key} className="pool-env" role="group" aria-label={t('managed.pool.envRow', { name: row.name || '…' })}>
                  <input
                    className="input"
                    aria-label={t('managed.pool.envName')}
                    placeholder="QWEN_OPENAI_BASE_URL"
                    value={row.name}
                    onChange={e => setEnv(list => list.map(x => (x.key === row.key ? { ...x, name: e.target.value } : x)))}
                    aria-invalid={!!errors[`env-${row.key}`] || undefined}
                    aria-describedby={described(`env-${row.key}`)}
                  />
                  <input
                    className="input"
                    type={row.secret ? 'password' : 'text'}
                    autoComplete={row.secret ? 'new-password' : 'off'}
                    aria-label={t('managed.pool.envValue')}
                    placeholder={row.set ? t('managed.form.secretPlaceholder') : ''}
                    value={row.value}
                    onChange={e => setEnv(list => list.map(x => (x.key === row.key ? { ...x, value: e.target.value } : x)))}
                  />
                  <label className="check-row">
                    <input
                      type="checkbox"
                      checked={row.secret}
                      onChange={e => setEnv(list => list.map(x => (x.key === row.key ? { ...x, secret: e.target.checked, set: e.target.checked && x.set } : x)))}
                    />
                    {t('managed.pool.envSecret')}
                    {row.set && <span className="tag ok">{t('managed.form.secretSet')}</span>}
                  </label>
                  <button type="button" className="btn ghost" aria-label={t('managed.pool.envRemove', { name: row.name || '…' })} onClick={() => setEnv(list => list.filter(x => x.key !== row.key))}>
                    ✕
                  </button>
                  {fieldError(`env-${row.key}`)}
                </div>
              ))}
              <div>
                <button type="button" className="btn" onClick={() => setEnv(list => [...list, { key: ++envSeq, name: '', value: '', secret: false, set: false }])}>
                  {t('managed.pool.envAdd')}
                </button>
              </div>
            </details>
            <SessionSettingsSection
              idBase={id}
              settings={settings}
              errors={errors}
              assertive={saveErrors}
              open={settingsOpen}
              onToggle={setSettingsOpen}
              onText={(pid, text) => setSettings(v => ({ ...v, [pid]: text }))}
              onError={setSettingError}
            />
            <p className="hint pool-save-rule">{t('managed.pool.saveRule')}</p>
            {saveError && (
              <div className="err-box" role="alert">
                {saveError}
              </div>
            )}
          </div>
          <div className="modal-foot">
            <button type="button" className="btn ghost" onClick={onClose}>
              {t('managed.cancel')}
            </button>
            <button type="submit" className="btn primary" disabled={saving || !provider}>
              {saving ? t('managed.saving') : t('managed.save')}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}
