-- change `compute-providers` (design D4, D11; B4 of the review): the build the hub last recreated a managed machine for (`update_target`) and the build
-- the machine had then (`update_from`). A machine that comes back on the same old build is not recreated again for the same target (the image of the
-- provider is behind the hub): no loop of stops and starts. Both NULL — no recreate pending or it applied.
ALTER TABLE managed_machines ADD COLUMN update_target text;
ALTER TABLE managed_machines ADD COLUMN update_from text;
