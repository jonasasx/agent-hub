// Git remotes and the names of the folders they are cloned into (change compute-providers, design D9): one implementation for the hub, the web and the agent.
// Requirement: Домашний репозиторий пользователя; Клон репозитория проекта при первой сессии

/** The longest name of the folder a repository is cloned into. */
export const REPO_FOLDER_MAX = 200;
export const GIT_REMOTE_MAX = 2000;

// eslint-disable-next-line no-control-regex
const FOLDER_BAD_CHARS = /[\u0000-\u001f<>"|?*:]/;
const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/;
const SCP_RE = /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9][A-Za-z0-9.-]*[A-Za-z0-9]):(?!\/\/)(.+)$/;

/**
 * The form a remote is cloned by: `https://host/path`, with `git@host:path` turned into `https://host/path.git`. Only `https` hosts are supported (no SSH
 * keys, no `http`, no `file:`); a remote with a user name or password in the address is refused, tokens never live in a remote. Throws on anything else.
 */
export function normalizeGitRemote(input: string): string {
  const raw = input.trim();
  if (!raw) throw new Error('the git remote is empty');
  if (raw.length > GIT_REMOTE_MAX) throw new Error('the git remote is too long');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000- \u007f]/.test(raw)) throw new Error('the git remote must not contain spaces or control characters');
  if (/^https:\/\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error('the git remote is not a valid address');
    }
    if (url.username || url.password) throw new Error('the git remote must not carry a user name or a password');
    if (url.search || url.hash) throw new Error('the git remote must not carry a query or a fragment');
    const path = url.pathname.replace(/\/+$/, '');
    if (!url.hostname || path.split('/').filter(Boolean).length === 0) throw new Error('the git remote has no repository path');
    if (path.split('/').some(segment => segment === '..' || segment === '.')) throw new Error('the git remote must not contain . or ..');
    return `https://${url.host}${path}`;
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(raw)) throw new Error('only https git remotes are supported');
  const scp = SCP_RE.exec(raw);
  if (!scp) throw new Error('the git remote is not an https address or git@host:path');
  const host = scp[1]!;
  const path = scp[2]!.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!HOST_RE.test(host) || !path) throw new Error('the git remote is not an https address or git@host:path');
  if (path.split('/').some(segment => !segment || segment === '..' || segment === '.')) throw new Error('the git remote must not contain empty segments, . or ..');
  return `https://${host}/${path.endsWith('.git') ? path : `${path}.git`}`;
}

/** The host (with the port, lower case) of a remote; null if it is not a supported remote. */
export function gitRemoteHost(remote: string): string | null {
  try {
    return new URL(normalizeGitRemote(remote)).host.toLowerCase();
  } catch {
    return null;
  }
}

/** The default name of the folder of a remote: the last segment of its path without `.git`; null if the remote is not supported or has no usable name. */
export function gitRemoteFolder(remote: string): string | null {
  let url: URL;
  try {
    url = new URL(normalizeGitRemote(remote));
  } catch {
    return null;
  }
  const last = url.pathname.split('/').filter(Boolean).pop() ?? '';
  const name = last.replace(/\.git$/i, '');
  return isRepoFolderName(name) ? name : null;
}

/** A name of one folder: not empty, one segment (no `/`, `\`), not `.` or `..`, no leading dot, no control or reserved characters, at most `REPO_FOLDER_MAX`. */
export function isRepoFolderName(name: string): boolean {
  if (!name || name.length > REPO_FOLDER_MAX) return false;
  if (name.startsWith('.')) return false;
  if (/[\\/]/.test(name)) return false;
  if (FOLDER_BAD_CHARS.test(name)) return false;
  if (name !== name.trim() || name.endsWith('.')) return false;
  return true;
}

/** The checked name of a folder; throws when `isRepoFolderName` says no (the hub answers 400 `invalid_request`). */
export function checkRepoFolderName(name: string): string {
  if (!isRepoFolderName(name)) throw new Error('the folder name must be one segment without /, \\, .., a leading dot or reserved characters');
  return name;
}

/** The folder a remote is cloned into: the given name (checked), else the last segment of the remote. Throws when neither is usable. */
export function repoFolderFor(remote: string, folder?: string | null): string {
  const given = folder?.trim();
  if (given) return checkRepoFolderName(given);
  const derived = gitRemoteFolder(remote);
  if (!derived) throw new Error('the folder name cannot be taken from the remote, give one');
  return derived;
}
