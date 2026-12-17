-- change `compute-providers` (design D8, D11): the git hosts the administrator lists, the credentials of a user for a host and the sign-in states of the OAuth flow.
-- Every secret column is a ciphertext (SUBSCRIPTION_TOKEN_KEY): the secret of the OAuth application `git-host:<id>:secret`, the tokens of a credential
-- `git-cred:<id>:access` and `git-cred:<id>:refresh`, the PKCE verifier `git-oauth:<state_hash>`.
CREATE TABLE git_hosts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- `gitlab.example.com` (with the port when it is not 443), lower case, no scheme
  host             text NOT NULL UNIQUE CHECK (host = lower(host) AND length(host) BETWEEN 1 AND 255 AND host !~ '[/\s]'),
  kind             text NOT NULL CHECK (kind IN ('gitlab', 'token')),
  oauth_client_id  text,
  oauth_secret_enc bytea,
  scopes           text NOT NULL DEFAULT 'read_user read_repository write_repository',
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE git_credentials (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  host_id     uuid NOT NULL REFERENCES git_hosts (id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('oauth', 'token')),
  -- the user name on the host
  username    text NOT NULL,
  access_enc  bytea NOT NULL,
  refresh_enc bytea,
  expires_at  timestamptz,
  state       text NOT NULL DEFAULT 'ok' CHECK (state IN ('ok', 'relogin', 'rejected')),
  last_used_at timestamptz,
  rejected_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, host_id)
);
CREATE INDEX git_credentials_host_idx ON git_credentials (host_id);

CREATE TABLE git_oauth_states (
  -- sha256 of the one-time `state` of the redirect
  state_hash   bytea PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  host_id      uuid NOT NULL REFERENCES git_hosts (id) ON DELETE CASCADE,
  verifier_enc bytea NOT NULL,
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX git_oauth_states_expires_idx ON git_oauth_states (expires_at);
