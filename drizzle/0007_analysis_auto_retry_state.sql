ALTER TABLE games ADD COLUMN analysis_retry_count INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE games ADD COLUMN analysis_next_retry_at INTEGER;
--> statement-breakpoint
ALTER TABLE games ADD COLUMN analysis_failure_kind TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE games ADD COLUMN analysis_run_token TEXT;
--> statement-breakpoint
UPDATE games
SET status = 'analyzing',
    analysis_error = '',
    analysis_message = '检测到上次后台中断，准备自动恢复',
    analysis_retry_count = 1,
    analysis_next_retry_at = 0,
    analysis_failure_kind = 'transient',
    analysis_run_token = NULL,
    analysis_heartbeat_at = NULL,
    updated_at = CAST(strftime('%s','now') AS INTEGER) * 1000
WHERE confirmed_at IS NOT NULL
  AND status = 'confirmed'
  AND analysis_progress > 0
  AND analysis_error LIKE '分析在后台中断了%';
