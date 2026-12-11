-- Dashboards people build — and the assistant builds on request.
--
-- A dashboard is a SPEC (filters and widgets), never a snapshot: every widget
-- re-reads the warehouse when it is opened, through the same definitions as the
-- built-in pages, and shows each reader only what their access allows.
CREATE TABLE IF NOT EXISTS "custom_dashboard" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "name" text NOT NULL,
  "description" text,
  "spec" jsonb NOT NULL,
  "created_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "created_by_agent" boolean NOT NULL DEFAULT false,
  "is_shared" boolean NOT NULL DEFAULT true,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "custom_dashboard_updated_idx" ON "custom_dashboard" ("updated_at");
