ALTER TABLE upload_images ADD COLUMN image_base64 text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE moves ADD COLUMN alts_json text NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE moves ADD COLUMN chain_break integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE games ADD COLUMN scan_warning text NOT NULL DEFAULT '';
