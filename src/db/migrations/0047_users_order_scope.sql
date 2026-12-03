-- Staff order scope: which shipment types a staff member may work with.
-- 'both' = no restriction (default). Super-admins ignore this at runtime.
-- Existing staff keep full access via DEFAULT both.

ALTER TABLE users
  ADD COLUMN order_scope text NOT NULL DEFAULT 'both'
    CHECK (order_scope IN ('domestic', 'international', 'both'));

COMMENT ON COLUMN users.order_scope IS
  'domestic | international | both — which order shipment_types this staff may access. Super-admin bypasses at runtime.';
