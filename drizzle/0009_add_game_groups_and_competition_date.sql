CREATE TABLE game_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
ALTER TABLE games ADD COLUMN group_id INTEGER REFERENCES game_groups(id) ON DELETE SET NULL;
