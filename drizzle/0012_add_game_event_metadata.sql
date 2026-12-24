ALTER TABLE games ADD COLUMN white_rating integer;
--> statement-breakpoint
ALTER TABLE games ADD COLUMN black_rating integer;
--> statement-breakpoint
ALTER TABLE games ADD COLUMN event_name text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE games ADD COLUMN round_label text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE games ADD COLUMN board_label text DEFAULT '' NOT NULL;
