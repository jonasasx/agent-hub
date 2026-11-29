-- the choices made since the up go back to the two columns (a user without a row has none)
UPDATE users u SET last_subscription_id = (SELECT l.subscription_id FROM user_last_subscription l WHERE l.user_id = u.id AND l.provider = 'claude');
UPDATE users u SET last_codex_subscription_id = (SELECT l.subscription_id FROM user_last_subscription l WHERE l.user_id = u.id AND l.provider = 'codex');
DROP TABLE user_last_subscription;
