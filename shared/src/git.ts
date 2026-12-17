// Git hosts and the credentials of a user (change `compute-providers`, design D8, D9, D11, D13): the types of the hub API and the web.
// The wire messages of the credential helper live in protocol.ts.
// Requirement: Git-хосты; Выдача учётных данных git на управляемой машине

export const GIT_HOST_KINDS = ['gitlab', 'token'] as const;
export type GitHostKind = (typeof GIT_HOST_KINDS)[number];

export const GIT_CREDENTIAL_KINDS = ['oauth', 'token'] as const;
export type GitCredentialKind = (typeof GIT_CREDENTIAL_KINDS)[number];

/** `ok` — usable, `relogin` — the refresh failed, the user signs in again, `rejected` — git got a refusal for the credential. */
export const GIT_CREDENTIAL_STATES = ['ok', 'relogin', 'rejected'] as const;
export type GitCredentialState = (typeof GIT_CREDENTIAL_STATES)[number];

/** Default scopes of the OAuth application of a `gitlab` host. */
export const GIT_DEFAULT_SCOPES = 'read_user read_repository write_repository';

/** `GET /api/git/hosts`: a host without the secret of its OAuth application. */
export interface GitHostView {
  id: string;
  /** `gitlab.example.com`, no scheme. */
  host: string;
  kind: GitHostKind;
  oauthClientId: string | null;
  /** The secret of the OAuth application is stored; its value is never returned. */
  hasSecret: boolean;
  scopes: string;
  /** The address the OAuth application is registered with (`<hub>/git/oauth/callback`), for the form of the administrator. */
  redirectUri: string;
  createdAt: string;
}

/** `GET /api/git/credentials`: the credential of the user for a host without the tokens. */
export interface GitCredentialView {
  hostId: string;
  host: string;
  hostKind: GitHostKind;
  kind: GitCredentialKind;
  username: string;
  state: GitCredentialState;
  /** ISO times. */
  createdAt: string;
  lastUsedAt: string | null;
  rejectedAt: string | null;
}

/** `GET /api/git/hosts`. */
export interface GitHostsResponse {
  hosts: GitHostView[];
}

/** `GET /api/git/credentials`. */
export interface GitCredentialsResponse {
  credentials: GitCredentialView[];
}

/** `POST /api/git/hosts` (admin). */
export interface GitHostRequest {
  host: string;
  kind: GitHostKind;
  oauthClientId?: string | null;
  oauthSecret?: string;
  scopes?: string;
}

/** `PATCH /api/git/hosts/:id` (admin): the host and its kind do not change; an empty or absent `oauthSecret` keeps the stored secret. */
export type GitHostPatch = Pick<GitHostRequest, 'oauthClientId' | 'oauthSecret' | 'scopes'>;

/** `PUT /api/git/credentials/:hostId`: a personal access token of the user. */
export interface GitTokenRequest {
  username: string;
  token: string;
}

/** `PUT /api/preferences/home-repo`: `remote: null` removes the home repository; no `folder` — the last segment of the remote. */
export interface HomeRepoRequest {
  remote: string | null;
  folder?: string | null;
}

/** The author of the commits on a managed machine (`welcome.managed.gitIdentity`). */
export interface GitIdentity {
  name: string;
  email: string;
}

/** The home repository of a user (`user_preferences.home_repo_*`, `GET/PUT /api/preferences/home-repo`). */
export interface HomeRepoView {
  /** `https://host/path.git`; null — none. */
  remote: string | null;
  /** The folder under the home directory of the machine the repository is cloned into. */
  folder: string | null;
}
