-- A slow lock (a long transaction on sessions) fails the start in 5 s instead of hanging it; the file runs in one transaction.
SET LOCAL lock_timeout = '5s';
-- change `provider-unification` (design D10): the id of a session in its provider's own transcripts is not Claude's alone —
-- claude_session_id becomes provider_session_id. Metadata only: no table is rewritten.
ALTER TABLE sessions RENAME COLUMN claude_session_id TO provider_session_id;
ALTER TABLE sessions RENAME CONSTRAINT sessions_runner_id_claude_session_id_key TO sessions_runner_id_provider_session_id_key;
ALTER TABLE transcript_files RENAME COLUMN claude_session_id TO provider_session_id;
ALTER INDEX transcript_files_claude_idx RENAME TO transcript_files_provider_idx;
ALTER TABLE pending_agent_meta RENAME COLUMN claude_session_id TO provider_session_id;
