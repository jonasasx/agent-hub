-- Back to the kinds of before 066. 067 down has already dropped `managed_machines`; a runner of the kind `managed` is not deleted (its sessions
-- stay): it becomes a machine of the old hub, revoked (state `disabled`, no token), the old image shows it as «отключена».
UPDATE runners SET kind = 'machine', state = 'disabled', token_hash = NULL, token_hash_next = NULL WHERE kind = 'managed';
ALTER TABLE runners DROP CONSTRAINT IF EXISTS runners_kind_check;
-- the second value of the MVP placeholder in 001 had no code and is not restored: the old image only ever wrote `machine`
ALTER TABLE runners ADD CONSTRAINT runners_kind_check CHECK (kind IN ('machine'));
DROP TABLE IF EXISTS managed_pools;
