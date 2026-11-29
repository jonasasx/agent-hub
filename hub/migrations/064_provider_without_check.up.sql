-- change `provider-unification` (design D8): the provider in the database is data, the application checks it against the registry of
-- providers (providerSchema) when it is written. A CHECK that lists the providers made every new provider a migration (031, 056).
-- Every CHECK of the three columns that names providers is found in the catalog and dropped, whatever its name on this database.
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conrelid::regclass::text AS tbl, conname
    FROM pg_constraint
    WHERE contype = 'c'
      AND conrelid IN ('sessions'::regclass, 'subscriptions'::regclass, 'user_preferences'::regclass)
      AND pg_get_constraintdef(oid) ~ '(claude|codex|qwen)'
      AND pg_get_constraintdef(oid) ~ '(\mprovider\M|last_provider)'
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', c.tbl, c.conname);
  END LOOP;
  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE contype = 'c'
      AND conrelid IN ('sessions'::regclass, 'subscriptions'::regclass, 'user_preferences'::regclass)
      AND pg_get_constraintdef(oid) ~ '(claude|codex|qwen)'
      AND pg_get_constraintdef(oid) ~ '(\mprovider\M|last_provider)'
  ) THEN
    RAISE EXCEPTION '064: a CHECK that lists providers is still on sessions, subscriptions or user_preferences';
  END IF;
END $$;
