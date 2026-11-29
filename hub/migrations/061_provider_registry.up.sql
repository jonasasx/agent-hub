-- change `provider-unification` (design D3): the providers of a machine as the agent reported them in `providerRegistry` of hello and
-- agent.status (1.23); NULL — an agent below 1.23 or never reported. Additive: the columns claude_* and providers stay.
ALTER TABLE runners ADD COLUMN provider_registry jsonb;
