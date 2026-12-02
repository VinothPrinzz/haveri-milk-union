-- ════════════════════════════════════════════════════════════════════
-- Haveri Milk Union — agency type on the customer master
-- 0088_dealer_agency_type.sql
--
-- Why:
--   customer_type (Retail-Dealer / Credit Inst-MRP / Credit Inst-Dealer /
--   Parlour-Dealer) drives pricing, credit and invoicing, so it cannot carry
--   the union's own classification of agencies. The union sorts agencies as
--   Day Counter / Agent / Parlour / Franchise / Credit Institution / Others
--   and wants to filter reports (first: Milk Leakage Incentive) by it.
--
-- What:
--   dealers.agency_type  text NOT NULL DEFAULT 'agent', one of
--     day_counter | agent | parlour | franchise | credit_institution | others
--   Backfilled once from customer_type:
--     Parlour-Dealer            → parlour
--     Credit Inst-MRP / -Dealer → credit_institution
--     everything else           → agent
--   Day counters and franchises are then corrected in the customer master.
--
-- Apply MANUALLY on prod (src/apply-migration-0088.ts), BEFORE deploying the
-- API: the customer list and the leakage incentive report read the column.
-- Idempotent; safe to re-run (the backfill only touches NULLs).
-- ════════════════════════════════════════════════════════════════════

ALTER TABLE dealers ADD COLUMN IF NOT EXISTS agency_type text;

UPDATE dealers
   SET agency_type = CASE
         WHEN customer_type::text = 'Parlour-Dealer'          THEN 'parlour'
         WHEN customer_type::text LIKE 'Credit Inst-%'        THEN 'credit_institution'
         ELSE 'agent'
       END
 WHERE agency_type IS NULL;

ALTER TABLE dealers ALTER COLUMN agency_type SET DEFAULT 'agent';
ALTER TABLE dealers ALTER COLUMN agency_type SET NOT NULL;

ALTER TABLE dealers DROP CONSTRAINT IF EXISTS dealers_agency_type_check;
ALTER TABLE dealers ADD CONSTRAINT dealers_agency_type_check
  CHECK (agency_type IN ('day_counter', 'agent', 'parlour', 'franchise', 'credit_institution', 'others'));

CREATE INDEX IF NOT EXISTS idx_dealers_agency_type
  ON dealers (agency_type) WHERE deleted_at IS NULL;

COMMENT ON COLUMN dealers.agency_type IS
  'Union''s agency classification: day_counter | agent | parlour | franchise | credit_institution | others. Independent of customer_type (pricing).';
