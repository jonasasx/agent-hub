-- change `provider-unification` (design D7): the last explicit choice of a subscription per provider, one row per (user, provider),
-- instead of a column per provider on users. The old columns are copied and stay (a hub rolled back keeps working); they are dropped
-- by a later migration. A subscription deleted takes its row with it, as ON DELETE SET NULL cleared the column.
CREATE TABLE IF NOT EXISTS user_last_subscription (
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider        text NOT NULL,
  subscription_id uuid NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, provider)
);
INSERT INTO user_last_subscription (user_id, provider, subscription_id)
  SELECT id, 'claude', last_subscription_id FROM users WHERE last_subscription_id IS NOT NULL
  ON CONFLICT (user_id, provider) DO NOTHING;
INSERT INTO user_last_subscription (user_id, provider, subscription_id)
  SELECT id, 'codex', last_codex_subscription_id FROM users WHERE last_codex_subscription_id IS NOT NULL
  ON CONFLICT (user_id, provider) DO NOTHING;
