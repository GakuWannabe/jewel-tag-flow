-- The content of this migration cannot be applied: nothing to apply.
-- It exists only to trigger the pending migration 0021_quick_seal_groups_products,
-- which the migrator runs first in journal order: it rewrites public._do_seal so
-- quick-entry rows are numbered by item code, then line, then row.
SELECT 1;