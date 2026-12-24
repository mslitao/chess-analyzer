UPDATE `games`
SET `white_name` = '', `black_name` = '', `names_confirmed` = 0
WHERE `white_name` = 'White'
  AND `black_name` = 'Black'
  AND `white_name_confidence` IS NULL
  AND `black_name_confidence` IS NULL;
--> statement-breakpoint
UPDATE `upload_sessions`
SET `white_name` = '', `black_name` = ''
WHERE `white_name` = 'White' AND `black_name` = 'Black';
