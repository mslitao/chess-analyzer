# Chess Analyzer

Photograph a handwritten chess scoresheet, review the recognized moves, and
get a Stockfish-powered game review with kid-friendly coaching.

Built for scholastic chess: a parent photographs the paper scoresheet after a
tournament round, confirms the moves the recognizer was unsure about, and the
player gets a review that highlights good moves first, explains a small number
of mistakes in plain language (English and Chinese), and turns those mistakes
into a "find a better move" retry quiz.

## Features

- **Asynchronous scoresheet recognition.** Uploads only save the photos; OCR
  runs in a background worker, so the page never blocks on a long vision-model
  request. Leave and come back — the game appears in review when it is ready,
  usually within 1–3 minutes. Pages are recognized in parallel, each with its
  own retry budget, and a watchdog respawns a dead worker.
- **Client-side photo preparation.** Photos are cropped to the ink bounding
  box (dropping desk and tablecloth), downscaled, and compressed to a byte
  budget that adapts to the connection speed — before upload, starting as soon
  as the photo is picked.
- **Ink-only transcription with alternative readings.** The vision model
  transcribes what is written, not what "should" have been played, and reports
  alternative readings for genuinely ambiguous handwriting.
- **Beam-search legality repair.** Instead of fixing moves greedily one ply at
  a time, the whole game is solved globally with a beam search whose edit
  costs model handwriting confusions (N/K, b/d, c/e, 1/7, O/Q/0, …). A missed
  or extra recorded ply becomes a marked chain break and assembly resyncs
  after it instead of failing.
- **Degrade, never fail.** An unreadable page, an empty transcript, zero
  readable moves, or a broken move chain still produces a complete, editable
  game: uncertain moves are best-effort guesses flagged yellow for review, and
  a scan warning names what could not be read. Recognition never errors out or
  hangs because the scoresheet itself is inconsistent.
- **Move review.** Confirm names and yellow moves, correct any ply from legal
  candidates or by typing SAN, append moves manually, and keep the original
  photos attached to the game.
- **Stockfish analysis.** Full-game engine analysis (Stockfish 17.1, depth
  configurable per run) with an evaluation curve, per-ply best lines, and
  resumable background jobs with heartbeats and automatic retries.
- **Professional review layer.** Move classification by win-probability loss
  (Book / Best / Excellent / Good / Inaccuracy / Mistake / Miss / Blunder),
  accuracy % and ACPL for both sides with an opening/middlegame/endgame split,
  the 1–3 turning points where the game was decided, opening name and the ply
  where the game left book (small built-in opening table), a one-lesson
  summary, and a retry quiz built from the player's mistakes. Coaching
  writeups name the opponent's threat and the tactical motif, not just the
  engine's preferred move.
- **Exports.** PGN download/copy, per-game JSON, a shareable one-page HTML
  review, a tournament recap page, Lichess analysis link, and a full archive
  backup (ZIP of PGN + JSON + photos).

## Architecture

This is a [Muse](https://muse.ai) TypeScript space: a React client, typed
server actions, a per-space SQLite database (Drizzle), and blob storage for
scoresheet photos. It relies on the Muse space runtime for:

- `ctx.db` / `ctx.blobs` — structured rows and photo storage
- `ctx.inference.complete` — vision-model OCR and coaching writeups. The
  runtime inference API takes no model parameter, so no OCR model name is
  hardcoded anywhere; the platform chooses the model.
- `ctx.agent.spawnTask` — background workers for OCR and Stockfish analysis
- `ctx.executePrivileged` — running the Stockfish engine binary server-side
  (`server/src/privileged.ts`, via the `stockfish` npm package)

```
client/src/App.tsx        UI: import, move review, analysis, player profile
client/src/chessboard/    Board rendering
server/src/actions.ts     All server actions (OCR pipeline, beam search,
                          analysis jobs, exports)
server/src/schema.ts      Drizzle schema
server/src/privileged.ts  Stockfish engine runner
drizzle/                  SQL migrations
```

## Running it

You need [Bun](https://bun.sh) and access to the Muse space runtime (the
`@hatch/space-sdk` package is provided by that runtime; it is not on the
public npm registry, so a plain `bun install` outside Muse will not resolve
it). Inside a Muse workspace:

```bash
bun install
bun run typecheck   # client + server
bun run build       # server bundle + client bundle
```

Deploying is done by the Muse space builder, which applies the Drizzle
migrations in `drizzle/` and serves `client/dist/index.html` with the action
endpoint. There are no environment variables or API keys to configure: model
access, storage, and background tasks come from the runtime.

## Configuration

All recognition tuning lives in two named config objects — no magic numbers
scattered through the pipeline:

- **`OCR_CONFIG`** (`server/src/actions.ts`) — page limit, confidence
  thresholds, beam width/branching, chain-break penalty, per-page attempt
  budget and backoff, upload visibility window. The OCR timeout is derived
  from photo size (`45s + 25s per megapixel`, capped at 120s), and the
  worker-stale window is derived from the attempt budget, so the values stay
  consistent when you change one of them. The OCR prompt is built by
  `ocrPrompt(attempt)` in the same file.
- **`PHOTO_CONFIG`** (`client/src/App.tsx`) — page limit (keep in sync with
  the server), max file size, max image side, fast/slow byte budgets, JPEG
  quality steps, crop margins, and short-call retry policy.
- **`PLAYER_NAME`** (`server/src/actions.ts`, mirrored as a name pattern in
  the client) — the player whose games this deployment tracks. Coaching,
  accuracy, and retry features focus on that player's side. The shipped value
  is the fictional name "Alex"; change it to your player's name. Example
  ratings and event names in the UI are likewise fictional placeholders.

## Design notes

- **Why asynchronous OCR:** a vision-model call can take a minute or more.
  Holding the upload request open for it caused "stuck" uploads and duplicate
  games when the response was lost after the server had finished. Upload now
  returns in seconds; recognition happens in the background and the finished
  game opens automatically.
- **Why beam search:** greedy per-ply repair makes early mistakes that poison
  every later position. Scoring the whole game at once — with handwriting
  confusion costs and alternative readings — recovers the intended scoresheet
  far more often, and a priced "pass" transition resyncs after a missed ply.
- **What is deliberately not claimed:** Great/Brilliant move labels need
  multi-PV search and sacrifice detection that the stored analysis does not
  contain, so they are not shown. The opening table is a small built-in list
  of common openings, not a full ECO database.

## License

MIT — see [LICENSE](LICENSE). Stockfish itself is GPLv3 and is consumed as the
`stockfish` npm dependency; no engine binaries are vendored in this repo.
