-- One HubSpot account can be several QuickBooks customers: Morgan & Morgan is
-- one company in HubSpot and a record per office in QuickBooks. The first
-- customer stays in qbo_customer_id; the others chosen with it are kept here.
ALTER TABLE "map_company_customer" ADD COLUMN IF NOT EXISTS "also_customer_ids" jsonb DEFAULT '[]'::jsonb NOT NULL;
