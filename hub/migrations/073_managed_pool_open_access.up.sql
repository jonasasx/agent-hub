-- change `managed-open-access` (design D1-D3): users admitted to a pool besides its groups, the text of a refusal and the hint to get a subscription.
-- Additive: an existing pool keeps its meaning (both lists empty or groups only), no hints.
ALTER TABLE managed_pools
  ADD COLUMN access_users text[] NOT NULL DEFAULT '{}',
  ADD COLUMN access_hint text,
  ADD COLUMN subscription_hint text;
