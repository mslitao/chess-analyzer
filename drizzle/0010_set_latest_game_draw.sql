UPDATE games
SET result = '1/2-1/2',
    updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE id = (
  SELECT id
  FROM games
  WHERE status <> 'failed'
  ORDER BY created_at DESC, id DESC
  LIMIT 1
)
AND result = '*';
