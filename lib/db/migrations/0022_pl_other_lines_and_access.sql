-- 1. The P&L follows QuickBooks' own structure.
--
-- Westport's review of 2020–2025 against QuickBooks (December 2026): revenue
-- was slightly high and gross profit wrong in 2020–2022 while net profit was
-- right; from 2023 operating expenses were wrong while depreciation and
-- amortization appeared. QuickBooks' "Other Income" section had been counted
-- as revenue and its "Other Expenses" section (depreciation, amortization,
-- interest) as operating expenses. They are their own lines now, below net
-- operating income, exactly as QuickBooks prints them.
ALTER TYPE "reporting_line" ADD VALUE IF NOT EXISTS 'other_income';
--> statement-breakpoint
ALTER TYPE "reporting_line" ADD VALUE IF NOT EXISTS 'other_expense';
--> statement-breakpoint
ALTER TABLE "fact_pl_actual" ADD COLUMN IF NOT EXISTS "other_income" numeric(18, 4) NOT NULL DEFAULT '0';
--> statement-breakpoint
ALTER TABLE "fact_pl_actual" ADD COLUMN IF NOT EXISTS "other_expense" numeric(18, 4) NOT NULL DEFAULT '0';
--> statement-breakpoint
-- MEMO: depreciation and amortization accounts, wherever QuickBooks lists them
-- (operating or other expenses). Already inside those totals; never subtracted again.
ALTER TABLE "fact_pl_actual" ADD COLUMN IF NOT EXISTS "depreciation_amortization" numeric(18, 4) NOT NULL DEFAULT '0';
--> statement-breakpoint
-- Which P&L logic a month was imported with. A closed month imported with an
-- older logic is restated once from QuickBooks (closed by the sync only), so a
-- correction to how QuickBooks becomes figures reaches the closed years too.
ALTER TABLE "dim_period" ADD COLUMN IF NOT EXISTS "pl_logic_version" text;
--> statement-breakpoint

-- 2. Access by role and by dashboard.
--
-- Westport, December 2026: "Setting up ability to have various users (like
-- sales) with limited access … we are not able to remove the Finance piece.
-- We want to be able to assign users by roles." A Sales role sees the sales
-- dashboards and never QuickBooks figures; any user's dashboards can also be
-- chosen one by one.
ALTER TYPE "user_role" ADD VALUE IF NOT EXISTS 'SALES';
--> statement-breakpoint
-- NULL = the role's default dashboards.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "page_access" text[];
--> statement-breakpoint
-- NULL = the role's default. false = no QuickBooks figures anywhere: pages,
-- exports, billed columns and the assistant.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "can_view_financials" boolean;
