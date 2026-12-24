UPDATE games
SET status = 'analyzing',
    analysis_error = '',
    analysis_message = '后台中断，正在自动重试（第 1 次）',
    analysis_retry_count = 1,
    analysis_next_retry_at = 0,
    analysis_failure_kind = 'transient',
    analysis_run_token = NULL,
    analysis_heartbeat_at = NULL,
    updated_at = CAST(strftime('%s','now') AS INTEGER) * 1000
WHERE confirmed_at IS NOT NULL
  AND status = 'confirmed'
  AND analysis_error LIKE '分析在后台中断了%';
