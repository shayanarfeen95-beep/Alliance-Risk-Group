-- 1. When a customer was set up in QuickBooks.
--
-- Westport, December 2026: "new logo should be a new logo/account that is setup
-- in Quickbooks that was not there prior." Filled by the next Customers pull.
ALTER TABLE "dim_qbo_customer" ADD COLUMN IF NOT EXISTS "created_on" date;
--> statement-breakpoint

-- 2. Whose account a HubSpot company is, whether or not it has a deal.
ALTER TABLE "fact_company" ADD COLUMN IF NOT EXISTS "owner_id" text;
--> statement-breakpoint
ALTER TABLE "fact_company" ADD COLUMN IF NOT EXISTS "owner_name" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fact_company_owner_idx" ON "fact_company" ("owner_name");
--> statement-breakpoint

-- 3. A counter that moves whenever anything a dashboard reads is written.
--
-- Every page used to read the whole warehouse window from the database on
-- every view, which spent the Neon plan's monthly allowance and took the site
-- down. A server that already holds the figures now asks for this one number
-- and re-reads only when it has moved (lib/db/versioned-cache.ts).
--
-- Kept as a row per connection slot rather than one row, so two imports running
-- at once do not wait on each other. Updated inside the writer's transaction:
-- a reader sees the new number only once the new figures are visible too.
CREATE TABLE IF NOT EXISTS "data_version" (
  "slot" integer PRIMARY KEY,
  "n" bigint NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION bump_data_version() RETURNS trigger AS $$
BEGIN
  INSERT INTO data_version (slot, n) VALUES (pg_backend_pid() % 64, 1)
  ON CONFLICT (slot) DO UPDATE SET n = data_version.n + 1;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "dim_period_data_version" ON "dim_period";
--> statement-breakpoint
CREATE TRIGGER "dim_period_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "dim_period"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "dim_division_data_version" ON "dim_division";
--> statement-breakpoint
CREATE TRIGGER "dim_division_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "dim_division"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "dim_account_data_version" ON "dim_account";
--> statement-breakpoint
CREATE TRIGGER "dim_account_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "dim_account"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "dim_deal_stage_data_version" ON "dim_deal_stage";
--> statement-breakpoint
CREATE TRIGGER "dim_deal_stage_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "dim_deal_stage"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "app_config_data_version" ON "app_config";
--> statement-breakpoint
CREATE TRIGGER "app_config_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "app_config"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "budget_scenario_data_version" ON "budget_scenario";
--> statement-breakpoint
CREATE TRIGGER "budget_scenario_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "budget_scenario"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "load_run_data_version" ON "load_run";
--> statement-breakpoint
CREATE TRIGGER "load_run_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "load_run"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "fact_pl_actual_data_version" ON "fact_pl_actual";
--> statement-breakpoint
CREATE TRIGGER "fact_pl_actual_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "fact_pl_actual"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "fact_bs_actual_data_version" ON "fact_bs_actual";
--> statement-breakpoint
CREATE TRIGGER "fact_bs_actual_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "fact_bs_actual"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "fact_aging_data_version" ON "fact_aging";
--> statement-breakpoint
CREATE TRIGGER "fact_aging_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "fact_aging"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "fact_budget_data_version" ON "fact_budget";
--> statement-breakpoint
CREATE TRIGGER "fact_budget_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "fact_budget"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "fact_headcount_data_version" ON "fact_headcount";
--> statement-breakpoint
CREATE TRIGGER "fact_headcount_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "fact_headcount"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "fact_gl_balance_data_version" ON "fact_gl_balance";
--> statement-breakpoint
CREATE TRIGGER "fact_gl_balance_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "fact_gl_balance"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "fact_company_total_data_version" ON "fact_company_total";
--> statement-breakpoint
CREATE TRIGGER "fact_company_total_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "fact_company_total"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "fact_deal_data_version" ON "fact_deal";
--> statement-breakpoint
CREATE TRIGGER "fact_deal_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "fact_deal"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "fact_deal_stage_history_data_version" ON "fact_deal_stage_history";
--> statement-breakpoint
CREATE TRIGGER "fact_deal_stage_history_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "fact_deal_stage_history"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "fact_contact_data_version" ON "fact_contact";
--> statement-breakpoint
CREATE TRIGGER "fact_contact_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "fact_contact"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "fact_meeting_data_version" ON "fact_meeting";
--> statement-breakpoint
CREATE TRIGGER "fact_meeting_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "fact_meeting"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "fact_company_data_version" ON "fact_company";
--> statement-breakpoint
CREATE TRIGGER "fact_company_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "fact_company"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "dim_qbo_customer_data_version" ON "dim_qbo_customer";
--> statement-breakpoint
CREATE TRIGGER "dim_qbo_customer_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "dim_qbo_customer"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "fact_customer_revenue_data_version" ON "fact_customer_revenue";
--> statement-breakpoint
CREATE TRIGGER "fact_customer_revenue_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "fact_customer_revenue"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "fact_invoice_data_version" ON "fact_invoice";
--> statement-breakpoint
CREATE TRIGGER "fact_invoice_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "fact_invoice"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "map_company_customer_data_version" ON "map_company_customer";
--> statement-breakpoint
CREATE TRIGGER "map_company_customer_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "map_company_customer"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "recon_result_data_version" ON "recon_result";
--> statement-breakpoint
CREATE TRIGGER "recon_result_data_version" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "recon_result"
  FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
