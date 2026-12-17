-- change `compute-providers` (design D9, D10, D11): the groups of a user from the claim of the sign-in (the access to a pool) and the home repository of the profile.
ALTER TABLE users ADD COLUMN groups text[] NOT NULL DEFAULT '{}';
-- when the groups were last read from the provider; NULL — never
ALTER TABLE users ADD COLUMN groups_at timestamptz;
-- `https://host/path.git` and the folder name under the home directory of a managed machine; both NULL — none
ALTER TABLE user_preferences ADD COLUMN home_repo_remote text;
ALTER TABLE user_preferences ADD COLUMN home_repo_folder text;
