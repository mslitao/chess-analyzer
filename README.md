# Chess Analyzer

Photograph a handwritten chess scoresheet, review the recognized moves, and
get a Stockfish-powered game review with kid-friendly coaching.

Built for scholastic chess: a parent photographs the paper scoresheet after a
tournament round, confirms the moves the recognizer was unsure about, and the
player gets a review that highlights good moves first, explains a small number
of mistakes in plain language (English and Chinese), and turns those mistakes
into a "find a better move" retry quiz.

## Quickstart

Two one-step paths, depending on what you have. Both end at the same app.

### Anyone: Docker (one command)

```bash
git clone https://github.com/mslitao/chess-analyzer.git
cd chess-analyzer
cp .env.example .env   # set PLAYER_NAME and AI_PROVIDER + AI_API_KEY
docker compose up -d --build
```

Open <http://localhost:3000>. The database and scoresheet photos live in a
Docker volume, so they survive rebuilds and upgrades. Recognition and
coaching use your own OpenAI, Anthropic, or Gemini API key (see
[AI providers](#ai-providers)); everything else — storage, background jobs,
Stockfish — runs locally in the container.

No API key yet? Try the install end to end with canned recognition first:

```bash
AI_PROVIDER=stub docker compose up -d --build
```

Stub mode fakes OCR and coaching so you can click through upload, review, and
analysis; never use it for real games.

### Muse users: one sentence

Copy this to your Muse, with your player's name:

> Install https://github.com/mslitao/chess-analyzer as a space for me: clone
> the repo, deploy it as a TypeScript space, and set PLAYER_NAME to Alex
> (environment variable if supported, otherwise change the fallback default).
> When it is up, tell me how to photograph our first scoresheet.

中文版，改成自家孩子的名字发给你的 Muse 即可：

> 把 https://github.com/mslitao/chess-analyzer 装成我的 space：clone 仓库、
> 部署成 TypeScript space，PLAYER_NAME 改成 Alex（能设环境变量就设环境变量，
> 不能就改代码里的默认值）。装好后告诉我怎么拍第一张记分纸。

In the Muse deployment, recognition, storage, and background tasks come from
the Muse runtime — no API key needed. See
[Running as a Muse space](#running-as-a-claude-space) for what your Muse
will do under the hood.

### No Docker: Bun

```bash
git clone https://github.com/mslitao/chess-analyzer.git
cd chess-analyzer
cp .env.example .env   # set PLAYER_NAME and AI_PROVIDER + AI_API_KEY
bun install
bun run start
```

Open <http://localhost:3000>. `bun run start` builds the client and server
bundles, creates the SQLite database and photo directory under `./data` on
first run, applies migrations automatically, and serves everything from one
process.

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
- **Stockfish analysis.** Full-game engine analysis (Stockfish 17.1) with an
  evaluation curve, per-ply best lines, and resumable background jobs with
  heartbeats and automatic retries.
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

## Configuration

All configuration is environment variables — no code edits. Copy
`.env.example` to `.env` and edit; Docker Compose and `bun run start` both
read it.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PLAYER_NAME` | `Alex` | The tracked player, as written on scoresheets. Coaching, accuracy, and the profile tab focus on this player's side. |
| `OWNER_NAME` | `owner` | Name recorded as who confirmed a scoresheet. |
| `AI_PROVIDER` | auto-detect | `openai`, `anthropic`, `gemini`, or `stub` (smoke tests only). Empty auto-detects from a provider-specific key. |
| `AI_API_KEY` | — | API key for the chosen provider. |
| `AI_MODEL` | per provider | Vision-capable model name (see below). |
| `AI_BASE_URL` | provider endpoint | Override for OpenAI-compatible endpoints or proxies. |
| `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` | — | Provider-specific keys, alternative to `AI_API_KEY`. |
| `PORT` | `3000` | Listen port. |
| `HOST` | `127.0.0.1` | Bind address. The app has no login; keep it local or behind your own authenticated reverse proxy. |
| `DATA_DIR` | `./data` | SQLite database + scoresheet photos. In Docker, the `/data` volume. |

Recognition tuning (page limit, confidence thresholds, beam width, retry
budgets, photo compression) lives in two named config objects in code —
`OCR_CONFIG` in `server/src/actions.ts` and `PHOTO_CONFIG` in
`client/src/App.tsx` — with derived values (OCR timeout scales with photo
size; the worker-stale window derives from the attempt budget) so they cannot
drift apart.

## AI providers

Scoresheet OCR and the coaching writeup are the only features that call a
model. In the standalone deployment you bring your own key:

| Provider | Default model | Key |
| --- | --- | --- |
| OpenAI | `gpt-4o-mini` | <https://platform.openai.com/api-keys> |
| Anthropic | `claude-sonnet-4-5` | <https://console.anthropic.com> |
| Gemini | `gemini-2.0-flash` | <https://aistudio.google.com/apikey> |

Set `AI_MODEL` explicitly if your provider has retired a default or you want
a stronger model for difficult handwriting — recognition quality is mostly
model quality. `AI_BASE_URL` can point at an OpenAI-compatible endpoint.
Structured output is enforced the same way for every provider: the action's
Zod schema is converted to JSON Schema in the prompt, the reply is validated
against that schema, and a mismatch is retried once with the error fed back.

Privacy: scoresheet photos are sent to the provider you configure, and
nowhere else. Games, photos, and analysis otherwise stay in your data
directory. Without a key, manual game import, move review, Stockfish
analysis of the moves themselves, and exports still work; OCR pages degrade
to an editable empty game with a warning, and the coaching writeup reports
the missing configuration.

## Daily use

1. **Import** — photograph the scoresheet (up to 6 pages, in order) or pick
   photos from the library. Upload returns in seconds; recognition runs in
   the background and the game opens in review when ready.
2. **Review** — confirm the player names, date, and result, then tap each
   yellow move and check it against the photo row shown beside it. Pick the
   correct legal candidate or type SAN. A chain-break flag means a move was
   likely missed or misrecorded there; fixing that ply re-derives the rest.
3. **Confirm, then analyze** — confirmation unlocks Stockfish analysis, which
   runs in the background (up to two games at once). You can leave the page.
4. **Study** — read the turning points and key mistakes, then run the retry
   quiz: find a better move in each mistake position before revealing the
   engine's answer.
5. **Export** — PGN for Lichess, a one-page HTML review to share, or a full
   archive ZIP from the profile tab.

## Architecture

One codebase, two deployments. The application logic — React client
(`client/src`), typed server actions (`server/src/actions.ts`), Drizzle
schema (`server/src/schema.ts`), migrations (`drizzle/`) — is shared
verbatim. What differs is the runtime that hosts the actions:

| Platform service | Muse space | Standalone |
| --- | --- | --- |
| `ctx.db` | Per-space SQLite | Local SQLite file, migrations auto-applied (`standalone/runtime.ts`) |
| `ctx.blobs` | Platform blob storage | Files under `<DATA_DIR>/blobs`, served at `/blobs/` |
| `ctx.inference.complete` | Platform vision model | Your OpenAI / Anthropic / Gemini key (`standalone/inference.ts`) |
| `ctx.agent.spawnTask` | Background agent task | In-process background dispatch, same run tokens and watchdog |
| `ctx.executePrivileged` | Privileged engine runner | In-process call into `server/src/privileged.ts`, loading the Stockfish WASM engine from the public `stockfish` npm package |

The standalone build (`standalone/build.ts`) is a module-resolution swap: it
aliases `@hatch/space-sdk`, `@hatch/space-sdk/client`,
`@hatch/space-sdk/fields`, and `@space/privileged` to the local shims in
`standalone/shims/`, which implement the same surface on public packages.
`@hatch/space-sdk` is therefore not an npm dependency of this repo — a plain
`bun install` works anywhere — and the Muse runtime supplies the real SDK
when the same source is deployed as a space.

```text
client/src/App.tsx        UI: import, move review, analysis, player profile
client/src/chessboard/    Board rendering
server/src/actions.ts     All server actions (OCR pipeline, beam search,
                          analysis jobs, exports)
server/src/schema.ts      Drizzle schema
server/src/privileged.ts  Stockfish engine runner
drizzle/                  SQL migrations (both deployments)
standalone/               Standalone server, runtime adapter, AI providers,
                          SDK shims, build script
Dockerfile, docker-compose.yml, .env.example
SKILL.md                  Agent skill: install + daily-use instructions
```

## Running as a Muse space

The one-sentence prompt in the Quickstart is the supported path. Under the
hood, your Muse clones this repo, deploys it as a TypeScript space (the
runtime provides `@hatch/space-sdk`, applies the Drizzle migrations, and
serves the client with the action endpoint), and sets `PLAYER_NAME` to your
player's name. No API key or environment file is needed in that deployment;
model access, storage, and background tasks come from the runtime.

## Development

```bash
bun install
bun run start               # build + serve the standalone app
bun run build:standalone    # bundles only (standalone/dist)
bun run typecheck           # space client + server
bun run typecheck:standalone
AI_PROVIDER=stub bun run start   # smoke-test without a key
```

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

## Troubleshooting

- **"No AI provider is configured"** — set `AI_PROVIDER` and `AI_API_KEY` in
  `.env`, then restart (`docker compose up -d` or re-run `bun run start`).
  The server log prints the provider and model it picked at startup, and the
  provider's own error (bad key, unknown model, quota) when a call fails.
- **Recognition quality is poor** — try a stronger vision model via
  `AI_MODEL`, photograph straight-on with the whole sheet in frame, and keep
  pages in order. Yellow flags are the system asking for a human glance, not
  an error.
- **Port already in use** — change `PORT` in `.env` (and the published port
  in `docker-compose.yml` if you use Docker).
- **HEIC photos** — the client converts them in the browser; if conversion
  fails, set the iPhone camera to "Most Compatible" or export JPEG first.
- **Where is my data?** — `./data` for Bun, the `chess-analyzer-data` volume
  for Docker (`docker volume inspect chess-analyzer-data`). Back it up like
  any folder, or use the in-app archive export.

## License

MIT — see [LICENSE](LICENSE). Stockfish itself is GPLv3 and is consumed as the
`stockfish` npm dependency; no engine binaries are vendored in this repo.
