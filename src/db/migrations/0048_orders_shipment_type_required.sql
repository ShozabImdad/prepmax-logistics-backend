-- Every order must be domestic or international.
--
-- Orders created before 0045 have shipment_type NULL ("type not set"). Those
-- are treated as international, then the column becomes NOT NULL so an order
-- can never be saved without a type again.
--
-- is_insured is only allowed on domestic orders (0046), and a NULL-type order
-- could never be insured, so the backfill cannot violate that CHECK.

UPDATE orders SET shipment_type = 'international' WHERE shipment_type IS NULL;

ALTER TABLE orders ALTER COLUMN shipment_type SET NOT NULL;

-- The partial index only existed to skip NULL rows; there are none now.
DROP INDEX IF EXISTS orders_shipment_type_idx;
CREATE INDEX orders_shipment_type_idx ON orders (shipment_type);
