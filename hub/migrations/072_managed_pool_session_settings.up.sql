-- change `managed-machines-polish` (design D4, D8): the settings of the sessions of a pool, `{ <provider>: <object> }`; the hub hands the object of the
-- provider of a session to the agent of a machine of the pool in session.start/resume (protocol 1.28). Not a secret. `{}` — the vendor defaults.
ALTER TABLE managed_pools ADD COLUMN session_settings jsonb NOT NULL DEFAULT '{}'::jsonb;
