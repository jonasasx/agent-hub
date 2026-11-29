-- change `provider-unification` (design D4): the utility model of the user — the provider and the model that answer the one-off turns of
-- the hub (session title, handoff draft, project classifier). NULL — not chosen yet. Existing users keep what the hub did before:
-- Claude with the alias `haiku` (the full id is not in the model list of Claude, so PUT of the same value would be a 400
-- invalid_model); a PROJECT_CLASSIFIER_MODEL overridden by the operator is not carried over; a user created later chooses.
ALTER TABLE user_preferences ADD COLUMN utility_provider text;
ALTER TABLE user_preferences ADD COLUMN utility_model text;
INSERT INTO user_preferences (user_id) SELECT id FROM users ON CONFLICT (user_id) DO NOTHING;
UPDATE user_preferences SET utility_provider = 'claude', utility_model = 'haiku';
