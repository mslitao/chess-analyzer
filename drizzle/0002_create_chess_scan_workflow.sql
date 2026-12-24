DROP TABLE IF EXISTS entries;
--> statement-breakpoint
CREATE TABLE games (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  white_name TEXT NOT NULL DEFAULT 'White',
  black_name TEXT NOT NULL DEFAULT 'Black',
  event_date TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL DEFAULT '*',
  status TEXT NOT NULL DEFAULT 'draft',
  confirmed_by TEXT,
  confirmed_at INTEGER,
  current_ply INTEGER NOT NULL DEFAULT 0,
  analysis_progress INTEGER NOT NULL DEFAULT 0,
  analysis_error TEXT NOT NULL DEFAULT '',
  analysis_started_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE scoresheet_images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  blob_key TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  sort_order INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE moves (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  ply_index INTEGER NOT NULL,
  move_number INTEGER NOT NULL,
  color TEXT NOT NULL,
  raw TEXT NOT NULL,
  adopted TEXT NOT NULL,
  confidence REAL NOT NULL,
  review_status TEXT NOT NULL,
  source_image_id INTEGER REFERENCES scoresheet_images(id),
  source_y REAL NOT NULL DEFAULT 0.5,
  candidates_json TEXT NOT NULL DEFAULT '[]',
  fen_after TEXT NOT NULL,
  uci TEXT NOT NULL DEFAULT '',
  user_confirmed INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE UNIQUE INDEX moves_game_ply_idx ON moves(game_id, ply_index);
--> statement-breakpoint
CREATE TABLE analyses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  engine TEXT NOT NULL,
  depth INTEGER NOT NULL,
  curve_json TEXT NOT NULL,
  plies_json TEXT NOT NULL,
  summary_zh TEXT NOT NULL,
  summary_en TEXT NOT NULL,
  highlights_json TEXT NOT NULL,
  improvements_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX analyses_game_idx ON analyses(game_id, id);
