-- Add a domestic / international classification to orders.
--
-- The client's admin panel needs to split carriers into domestic (ships within
-- Pakistan: M&P, TCS, Sonic, Leopards, FMX, Pakistan Post, SkyNet) vs
-- international (DHL, UPS, FedEx, DPD, EMX, SkyNet). The carrier the admin may
-- pick for a leg depends on which kind of shipment it is, and admins also want
-- to FILTER the orders list by domestic vs international.
--
-- This stores that classification on the order itself. Nullable on purpose:
-- every order created before this migration keeps NULL = "unspecified", so
-- nothing is mis-labelled and no backfill is required. The carrier column on
-- shipment_legs stays free-text (unchanged) — this column is the single piece
-- of structured domestic/international state.

ALTER TABLE orders
  ADD COLUMN shipment_type text
    CHECK (shipment_type IN ('domestic', 'international'));

-- Partial index: the filter only ever searches for the two real values, never
-- for NULL, so a partial index stays small and skips the large legacy-NULL set.
CREATE INDEX orders_shipment_type_idx
  ON orders (shipment_type)
  WHERE shipment_type IS NOT NULL;
