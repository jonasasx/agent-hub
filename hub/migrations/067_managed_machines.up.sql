-- change `compute-providers` (design D3, D4, D5, D10, D11): the managed machine — one per user and pool; the row of the runner (kind `managed`) is created
-- first, the resources of the provider appear at the first start. `phase` is the state machine of hub/src/managed/machines.ts.
CREATE TABLE managed_machines (
  runner_id            text PRIMARY KEY REFERENCES runners (id) ON DELETE CASCADE,
  pool_id              uuid NOT NULL REFERENCES managed_pools (id) ON DELETE RESTRICT,
  -- the owner of the runner (the hub writes both from the same user; a composite key to runners(user_id, id) would pin the constraint 036 rolls back)
  user_id              uuid NOT NULL REFERENCES users (id),
  phase                text NOT NULL DEFAULT 'absent' CHECK (phase IN ('absent', 'starting', 'running', 'stopping', 'asleep', 'failed', 'deleting')),
  phase_reason         text,
  -- since when nothing keeps the machine awake; NULL while something does or it is not running
  idle_since           timestamptz,
  -- [{kind, sessionId?, title?, detail?}] — what keeps the machine awake now (shared/src/managed.ts WakeReason)
  wake_reasons         jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- the agent refused to sleep: the next check waits until then
  sleep_deferred_until timestamptz,
  -- the user was deactivated or lost the access: the disk is destroyed after this moment
  disk_delete_after    timestamptz,
  started_at           timestamptz,
  stopped_at           timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (pool_id, user_id)
);
CREATE INDEX managed_machines_user_idx ON managed_machines (user_id);
CREATE INDEX managed_machines_disk_delete_idx ON managed_machines (disk_delete_after) WHERE disk_delete_after IS NOT NULL;
