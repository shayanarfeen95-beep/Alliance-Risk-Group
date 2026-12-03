-- SharePoint: the files and folders Westport registers, and what was read from them.
--
-- Alpyne checkpoint, 5 November 2026: the integration reads "a specific Excel
-- document rather than the entire SharePoint folder". Only registered links are
-- ever read; nothing else in the tenant is listed or opened.

ALTER TYPE "source_system" ADD VALUE IF NOT EXISTS 'SHAREPOINT';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "sharepoint_source" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "url" text NOT NULL,
  "label" text,
  "purpose" text NOT NULL DEFAULT 'reference',
  "kind" text,
  "name" text,
  "drive_id" text,
  "item_id" text,
  "added_by" uuid REFERENCES "users"("id"),
  "added_at" timestamp with time zone NOT NULL DEFAULT now(),
  "last_read_at" timestamp with time zone,
  "last_error" text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "sharepoint_document" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "source_id" uuid NOT NULL REFERENCES "sharepoint_source"("id") ON DELETE CASCADE,
  "drive_id" text NOT NULL,
  "item_id" text NOT NULL,
  "name" text NOT NULL,
  "path" text,
  "size" bigint,
  "modified_at" timestamp with time zone,
  "web_url" text,
  "etag" text,
  "summary" text,
  "preview" jsonb,
  "changed" boolean NOT NULL DEFAULT false,
  "read_at" timestamp with time zone,
  CONSTRAINT "sharepoint_document_item_uq" UNIQUE ("source_id", "drive_id", "item_id")
);
