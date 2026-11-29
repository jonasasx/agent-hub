-- Back to the CHECKs of before 064: sessions and the last provider know claude, codex, qwen (056); subscriptions claude, codex (032).
-- A provider the CHECKs do not know cannot be kept; as in 032/033 the rollback refuses (no row is deleted): remove or move those
-- rows deliberately, or restore the dump taken before the release.
DO $$
DECLARE
  n_sessions int;
  n_subscriptions int;
  n_preferences int;
BEGIN
  SELECT count(*) INTO n_sessions FROM sessions WHERE provider NOT IN ('claude', 'codex', 'qwen');
  SELECT count(*) INTO n_subscriptions FROM subscriptions WHERE provider NOT IN ('claude', 'codex');
  SELECT count(*) INTO n_preferences FROM user_preferences WHERE last_provider IS NOT NULL AND last_provider NOT IN ('claude', 'codex', 'qwen');
  IF n_sessions > 0 OR n_subscriptions > 0 OR n_preferences > 0 THEN
    RAISE EXCEPTION '064 down is not supported while providers unknown to the old CHECKs are stored: % session(s), % subscription(s), % user preference row(s); delete or change them first, or restore the dump taken before the release',
      n_sessions, n_subscriptions, n_preferences;
  END IF;
END $$;
ALTER TABLE sessions ADD CONSTRAINT sessions_provider_check CHECK (provider IN ('claude', 'codex', 'qwen'));
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_provider_check CHECK (provider IN ('claude', 'codex'));
ALTER TABLE user_preferences ADD CONSTRAINT user_preferences_last_provider_check CHECK (last_provider IN ('claude', 'codex', 'qwen'));
