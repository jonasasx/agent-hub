-- change `compute-providers` (design D11): the pools of managed machines — a place a provider module creates machines in — and the kind `managed` of a runner.
-- Secrets of the provider settings and the secret variables of the agent are AES-256-GCM ciphertexts (SUBSCRIPTION_TOKEN_KEY, AAD `managed-pool:<id>`);
-- `config` and `agent_env` never hold a secret value.
CREATE TABLE managed_pools (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  provider_id         text NOT NULL,
  config              jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- JSON object of the secret fields of the settings, encrypted; NULL — none stored
  secrets_enc         bytea,
  -- [{name, secret, value?}]: the variables of the agent the pool sets on its machines; `value` only for a plain one
  agent_env           jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- JSON object {name: value} of the secret variables, encrypted; NULL — none
  agent_env_enc       bytea,
  -- groups that may use the pool; empty — everybody
  access_groups       text[] NOT NULL DEFAULT '{}',
  sleep_after_min     integer NOT NULL DEFAULT 120 CHECK (sleep_after_min BETWEEN 15 AND 1440),
  disk_retention_days integer NOT NULL DEFAULT 30 CHECK (disk_retention_days BETWEEN 1 AND 365),
  -- the address of the hub the machines of the pool connect to; NULL — the public address of the hub
  hub_url             text,
  status              text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'error', 'disabled')),
  status_reason       text,
  checked_at          timestamptz,
  created_by          uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

-- runners.kind: `machine` (an agent the user connected) and `managed`. The second value of the MVP placeholder had no code, no row of it is expected;
-- a stray one becomes a revoked machine (state `disabled`, no token): its sessions stay readable.
ALTER TABLE runners DROP CONSTRAINT IF EXISTS runners_kind_check;
UPDATE runners SET kind = 'machine', state = 'disabled', token_hash = NULL, token_hash_next = NULL WHERE kind NOT IN ('machine', 'managed');
ALTER TABLE runners ADD CONSTRAINT runners_kind_check CHECK (kind IN ('machine', 'managed'));
