-- Insurance flag for domestic shipments.
--
-- Domestic orders can be marked insured or not. The flag drives the Urdu
-- liability wording printed on the receipt, air waybill and shipping label
-- (insured: company owes damages; not insured: it does not) and is shown on the
-- order details page.
--
-- NOT NULL DEFAULT false: every existing order becomes "not insured", which is
-- the safe wording (no promise of compensation is printed for old orders).
--
-- The CHECK keeps the flag meaningful: only domestic orders may be insured.
-- Changing an order away from domestic therefore has to clear the flag (the
-- API does this), and an international or unspecified order can never be
-- stored as insured.

ALTER TABLE orders
  ADD COLUMN is_insured boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT orders_insured_domestic_only
    CHECK (NOT is_insured OR shipment_type = 'domestic');
