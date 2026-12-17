// Managed machines and git (change `compute-providers`, design D13): the API errors and the notes of the feed as keys of the dictionaries
// (`hub.managed.*`, change i18n D4/D6). An error is rendered in the language of the request; a note is stored with its key and shown in the
// language of the reader. A reason that comes from outside (a provider, git) stays as it is, a parameter of the text.
import type { I18nText, ManagedErrorCode } from '@agent-hub/shared';
import { HttpError } from '../sessions/service.js';
import { keyed } from '../texts.js';

/** The key of a D13 code; `Why` — the same text with `{reason}` after it. */
const ERRORS: Record<ManagedErrorCode, { key: string; why?: string }> = {
  managed_access_denied: { key: 'hub.managed.accessDenied' },
  pool_unavailable: { key: 'hub.managed.poolUnavailable', why: 'hub.managed.poolUnavailableWhy' },
  pool_has_machines: { key: 'hub.managed.poolHasMachines' },
  machine_starting: { key: 'hub.managed.machineStarting' },
  machine_busy: { key: 'hub.managed.machineBusy' },
  managed_machine: { key: 'hub.managed.managedMachine' },
  subscription_required: { key: 'hub.managed.subscriptionRequired' },
  workspace_prepare_failed: { key: 'hub.managed.workspacePrepareFailed', why: 'hub.managed.workspacePrepareFailedWhy' },
  encryption_key_missing: { key: 'hub.managed.encryptionKeyMissing' },
  machine_failed: { key: 'hub.managed.machineFailed', why: 'hub.managed.machineFailed' },
};

/** An HttpError of a D13 code; `detail` — the reason after the general text (a provider error, a remote). */
export function managedError(status: number, code: ManagedErrorCode, detail?: string | null, extra?: Record<string, unknown>): HttpError {
  const e = ERRORS[code];
  const text: I18nText = detail && e.why ? keyed(e.why, { reason: detail }) : keyed(e.key);
  return new HttpError(status, code, text, extra);
}

/** 403 `managed_access_denied`; the text of the administrator of the pool (`access_hint`) follows the general text when there is one. */
export function accessDenied(hint?: string | null): HttpError {
  if (!hint) return managedError(403, 'managed_access_denied');
  return new HttpError(403, 'managed_access_denied', keyed('hub.managed.accessDeniedHint', { hint }));
}

/** 422 `subscription_required` with the label of the provider of the session; `hint` — the text of the pool for a user without a subscription. */
export function subscriptionRequired(providerLabel: string, extra?: Record<string, unknown>, hint?: string | null): HttpError {
  const text = hint ? keyed('hub.managed.subscriptionRequiredForHint', { provider: providerLabel, hint }) : keyed('hub.managed.subscriptionRequiredFor', { provider: providerLabel });
  return new HttpError(422, 'subscription_required', text, hint ? { ...extra, hint } : extra);
}

/** Notes of the feed of a session on a managed machine. */
export const MANAGED_NOTES = {
  waking: keyed('hub.managed.noteWaking'),
  wakeFailed: (reason: string) => keyed('hub.managed.machineFailed', { reason }),
  wakeLost: keyed('hub.managed.noteHubRestart'),
  stoppedOutside: keyed('hub.managed.noteStoppedOutside'),
  cloning: (remote: string) => keyed('hub.managed.noteCloning', { remote }),
  cloneFailed: (reason: string) => keyed('hub.managed.noteCloneFailed', { reason }),
  homeCloneFailed: (reason: string) => keyed('hub.managed.noteHomeRepoFailed', { reason }),
} as const;

/** «Машина не подключилась за N с» (D4): the reason of a failed start, stored on the machine as it is. */
export function startTimeoutReason(sec: number): string {
  return `the machine did not connect within ${sec} s`;
}
