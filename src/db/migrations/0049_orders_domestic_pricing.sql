-- Domestic order pricing breakdown.
--
-- Domestic orders have: base price (what we charge for the shipment), packing
-- charges and insurance amount (both ADDED), and a discount percentage
-- (DEDUCTED from the sum). The API computes
--     price = (base_price + packing_charges + insurance_amount) * (1 - discount_percent / 100)
-- and stores it in the existing `price` column, so invoices, documents and
-- manifests keep reading `orders.price` unchanged. International orders leave
-- these at 0 / NULL.

ALTER TABLE orders
  ADD COLUMN base_price        numeric(12,2),
  ADD COLUMN packing_charges   numeric(12,2) NOT NULL DEFAULT 0 CHECK (packing_charges >= 0),
  ADD COLUMN insurance_amount  numeric(12,2) NOT NULL DEFAULT 0 CHECK (insurance_amount >= 0),
  ADD COLUMN discount_percent  numeric(5,2)  NOT NULL DEFAULT 0 CHECK (discount_percent >= 0 AND discount_percent <= 100);
