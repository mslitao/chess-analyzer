ALTER TABLE games ADD COLUMN analysis_task_id TEXT;
--> statement-breakpoint
ALTER TABLE games ADD COLUMN analysis_heartbeat_at INTEGER;
--> statement-breakpoint
ALTER TABLE games ADD COLUMN analysis_message TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE games ADD COLUMN analysis_partial_json TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE games ADD COLUMN analysis_completed_unseen INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE upload_sessions (
  id TEXT PRIMARY KEY,
  white_name TEXT NOT NULL DEFAULT 'White',
  black_name TEXT NOT NULL DEFAULT 'Black',
  event_date TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL DEFAULT '*',
  expected_images INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'uploading',
  uploaded_count INTEGER NOT NULL DEFAULT 0,
  game_id INTEGER REFERENCES games(id),
  task_id TEXT,
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX upload_sessions_updated_idx ON upload_sessions(updated_at);
--> statement-breakpoint
CREATE TABLE upload_images (
  session_id TEXT NOT NULL REFERENCES upload_sessions(id) ON DELETE CASCADE,
  image_index INTEGER NOT NULL,
  blob_key TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  filename TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, image_index)
);
--> statement-breakpoint
CREATE INDEX upload_images_session_idx ON upload_images(session_id, image_index);