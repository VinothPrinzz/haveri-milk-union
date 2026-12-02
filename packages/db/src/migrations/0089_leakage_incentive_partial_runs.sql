-- ════════════════════════════════════════════════════════════════════
-- Haveri Milk Union — leakage incentive runs for a filtered set of agents
-- 0089_leakage_incentive_partial_runs.sql
--
-- Why:
--   Finance → Leakage Incentive now posts credit notes only for the agents
--   left by the page's Taluk / Agency Type filter (e.g. Day Counters and
--   Parlours of one taluk), so one period is settled in several runs.
--   0078's EXCLUDE constraint allowed only one posted run per day.
--
-- What:
--   • Drop leakage_runs_no_overlap. The rule is now per AGENT: an agent may
--     not sit in two posted runs whose periods overlap. The API enforces it
--     under the run's advisory lock (every post takes it), before inserting.
--   • leakage_incentive_runs.scope_note — what the run covered, as shown on
--     the page when it was posted ("Haveri · Day Counter, Parlour"); NULL
--     means every agent (all runs posted before this migration).
--   • Index on lines (dealer_id, run_id) for the per-agent overlap check.
--
-- Apply MANUALLY on prod (src/apply-migration-0089.ts) BEFORE deploying the
-- API. Idempotent; safe to re-run.
-- ════════════════════════════════════════════════════════════════════

ALTER TABLE leakage_incentive_runs DROP CONSTRAINT IF EXISTS leakage_runs_no_overlap;

ALTER TABLE leakage_incentive_runs ADD COLUMN IF NOT EXISTS scope_note text;

CREATE INDEX IF NOT EXISTS idx_leakage_runs_posted_period
  ON leakage_incentive_runs (period_from, period_to) WHERE status = 'posted';

CREATE INDEX IF NOT EXISTS idx_leakage_lines_dealer_run
  ON leakage_incentive_lines (dealer_id, run_id);

COMMENT ON COLUMN leakage_incentive_runs.scope_note IS
  'Filter the run was posted under (taluk · agency types); NULL = every agent in the period.';
