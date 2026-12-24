ALTER TABLE `games` ADD `white_name_confidence` real;
--> statement-breakpoint
ALTER TABLE `games` ADD `black_name_confidence` real;
--> statement-breakpoint
ALTER TABLE `games` ADD `names_confirmed` integer DEFAULT 1 NOT NULL;
