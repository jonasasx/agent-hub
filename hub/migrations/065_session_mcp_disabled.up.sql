-- change `provider-unification` (7.3): the MCP servers switched off for a session whose provider cannot do it on a live process
-- (mcpActions 'restart'): the hub keeps the set and passes it as `mcpDisabled` in session.start / session.resume.
CREATE TABLE session_mcp_disabled (
  session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  server_name text NOT NULL,
  PRIMARY KEY (session_id, server_name)
);
