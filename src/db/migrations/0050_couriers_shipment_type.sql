-- ============================================================================
-- 0050_couriers_shipment_type
-- Settings → Couriers previously only held the international Direct / Via /
-- By Sea catalog. Domestic booking options (Prepmax Standard/Express + Via
-- "<Carrier> Standard|Express") lived hardcoded in DomesticOrderForm.tsx.
--
-- Add shipment_type so domestic and international can share Direct/Via
-- category names without polluting each other's pickers, then seed the
-- domestic set that the form already used.
-- ============================================================================

ALTER TABLE couriers
  ADD COLUMN IF NOT EXISTS shipment_type text NOT NULL DEFAULT 'international'
    CHECK (shipment_type IN ('domestic', 'international'));

-- Existing rows from 0042 are the international catalog.
UPDATE couriers SET shipment_type = 'international' WHERE shipment_type IS DISTINCT FROM 'international';

-- Domestic never uses By Sea.
ALTER TABLE couriers DROP CONSTRAINT IF EXISTS couriers_domestic_category_chk;
ALTER TABLE couriers
  ADD CONSTRAINT couriers_domestic_category_chk
  CHECK (shipment_type <> 'domestic' OR category IN ('Direct', 'Via'));

-- Uniqueness must be per shipment type (Direct/"DHL" could exist for both later).
ALTER TABLE couriers DROP CONSTRAINT IF EXISTS couriers_category_name_key;
DROP INDEX IF EXISTS couriers_category_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS couriers_type_category_name_uniq
  ON couriers (shipment_type, category, name);

DROP INDEX IF EXISTS couriers_category_idx;
CREATE INDEX couriers_type_category_idx ON couriers (shipment_type, category, sort_order);

-- Domestic seed — mirrors DomesticOrderForm.domesticOptions() + KNOWN_CARRIERS
-- domestic list (Prepmax Direct; Via for each domestic/both carrier).
INSERT INTO couriers (public_id, shipment_type, category, name, level, min_days, max_days, sort_order) VALUES
  (gen_random_uuid()::text, 'domestic', 'Direct', 'Prepmax Standard', 'Standard', 4, 5, 1),
  (gen_random_uuid()::text, 'domestic', 'Direct', 'Prepmax Express',  'Express',  2, 2, 2),

  (gen_random_uuid()::text, 'domestic', 'Via', 'Pakistan Post Standard', 'Standard', 4, 5, 1),
  (gen_random_uuid()::text, 'domestic', 'Via', 'Pakistan Post Express',  'Express',  2, 2, 2),
  (gen_random_uuid()::text, 'domestic', 'Via', 'M&P Standard',           'Standard', 4, 5, 3),
  (gen_random_uuid()::text, 'domestic', 'Via', 'M&P Express',            'Express',  2, 2, 4),
  (gen_random_uuid()::text, 'domestic', 'Via', 'TCS Standard',           'Standard', 4, 5, 5),
  (gen_random_uuid()::text, 'domestic', 'Via', 'TCS Express',            'Express',  2, 2, 6),
  (gen_random_uuid()::text, 'domestic', 'Via', 'Sonic / Trax Standard',  'Standard', 4, 5, 7),
  (gen_random_uuid()::text, 'domestic', 'Via', 'Sonic / Trax Express',   'Express',  2, 2, 8),
  (gen_random_uuid()::text, 'domestic', 'Via', 'Leopards Standard',      'Standard', 4, 5, 9),
  (gen_random_uuid()::text, 'domestic', 'Via', 'Leopards Express',       'Express',  2, 2, 10),
  (gen_random_uuid()::text, 'domestic', 'Via', 'FMX Standard',           'Standard', 4, 5, 11),
  (gen_random_uuid()::text, 'domestic', 'Via', 'FMX Express',            'Express',  2, 2, 12)
ON CONFLICT DO NOTHING;
