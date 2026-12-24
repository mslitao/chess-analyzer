import { defineAction, InferenceSchemaError, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, gt, ne } from "drizzle-orm";
import { Chess } from "chess.js";
import { privileged } from "@space/privileged";
import * as schema from "./schema";

const resultSchema = z.enum(["1-0", "0-1", "1/2-1/2", "*"]);

// The tracked player and the confirming owner are deployment configuration,
// not logic: the standalone build rewrites these two lines to read the
// PLAYER_NAME / OWNER_NAME environment variables (see standalone/build.ts),
// and the client learns the player name from getWorkspace. Space action
// code may not read the process global, so the space deployment keeps the
// literal defaults below.
const PLAYER_NAME = "Alex";
const OWNER_NAME = "owner";
const PLAYER_NAME_PATTERN = new RegExp(PLAYER_NAME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");

// Every recognition knob lives here. Values that used to be independent magic
// numbers scattered across client and server (timeouts, claim/stale windows,
// retry counts, thresholds) are now derived from each other or from the
// actual photo, so they cannot drift apart: e.g. the worker-stale window is
// computed from the worst-case attempt budget instead of guessed separately.
// The client mirrors only maxPages (separate bundle); keep the two in sync.
const OCR_CONFIG = {
  maxPages: 6,
  // Confidence policy: a reading at/above exactConfidence is adopted as-is;
  // below it the move is yellow for a human glance. One threshold is shared
  // by move adoption and player-name acceptance so they cannot disagree.
  exactConfidence: 0.72,
  dateConfidence: 0.62,
  likelyScore: 0.62,
  likelyGap: 0.06,
  guessConfidenceCap: 0.4,
  candidateLimit: 5,
  // Beam search over the whole game (see rebuild): width/branch bound the
  // work per ply; passPenalty prices a suspected missed/extra ply.
  beamWidth: 16,
  beamBranch: 4,
  passPenalty: 1.2,
  altPenaltyPerRank: 0.04,
  // Inference timeout scales with photo size: a dense full page legitimately
  // takes longer than a cropped half page, so a flat cap either kills slow
  // pages or lets small ones hang. timeout = clamp(base + perMP * MP).
  timeoutBaseSecs: 45,
  timeoutPerMegapixelSecs: 25,
  timeoutMaxSecs: 120,
  // Background worker retries per page before degrading that page to an
  // empty transcript (the game is still assembled — recognition never
  // fails the whole scoresheet). Backoff grows between attempts.
  maxAttemptsPerPage: 3,
  retryBackoffMs: [2_000, 6_000] as readonly number[],
  // How long a finished/failed upload stays visible in the workspace.
  uploadVisibilityMs: 30 * 60_000,
  // Minimum spacing between watchdog respawns of a dead OCR worker.
  respawnMinIntervalMs: 30_000,
} as const;
function ocrTimeoutSecs(width: number, height: number) {
  const megapixels = (width * height) / 1_000_000;
  return Math.round(Math.min(OCR_CONFIG.timeoutMaxSecs, Math.max(OCR_CONFIG.timeoutBaseSecs, OCR_CONFIG.timeoutBaseSecs + OCR_CONFIG.timeoutPerMegapixelSecs * megapixels)));
}
// Worst case for one page: every attempt runs to its timeout plus backoffs.
// A worker untouched longer than this (plus slack for assembly) is dead.
const OCR_WORKER_STALE_MS = OCR_CONFIG.maxAttemptsPerPage * OCR_CONFIG.timeoutMaxSecs * 1000
  + OCR_CONFIG.retryBackoffMs.reduce((a, b) => a + b, 0) + 60_000;
// A session whose photos never all arrived: the client vanished mid-upload.
const UPLOAD_INCOMPLETE_STALE_MS = 200_000;
const imageInputSchema = z.object({
  data_base64: z.string().min(20).max(8_000_000),
  mime_type: z.enum(["image/jpeg", "image/png"]),
  width: z.number().int().positive().max(5000),
  height: z.number().int().positive().max(5000),
  filename: z.string().max(180),
});
const candidateSchema = z.object({ san: z.string(), score: z.number() });
const moveShape = z.object({
  id: z.number(), ply_index: z.number(), move_number: z.number(), color: z.enum(["w", "b"]),
  raw: z.string(), adopted: z.string(), confidence: z.number(), review_status: z.enum(["green", "yellow", "red"]), raw_legal: z.boolean(),
  source_image_id: z.number().nullable(), source_y: z.number(), candidates: z.array(candidateSchema), all_legal_moves: z.array(z.string()),
  fen_after: z.string(), uci: z.string(), user_confirmed: z.boolean(), is_manual: z.boolean(), is_guess: z.boolean(), terminal_with_continuation: z.boolean(), chain_break: z.boolean(),
});
const imageShape = z.object({ id: z.number(), url: z.string(), width: z.number(), height: z.number(), sort_order: z.number() });
const insightShape = z.object({
  ply_index: z.number().int().nonnegative(), title_zh: z.string(), detail_zh: z.string(), title_en: z.string(), detail_en: z.string(),
  actual_move: z.string().optional(), better_move: z.string().optional(), best_line: z.array(z.string()).optional(), loss_pawns: z.number().optional(), severity: z.enum(["inaccuracy", "mistake", "blunder", "critical"]).optional(),
  // Key-position depth (DecodeChess-style): what the opponent threatens and
  // the tactical motif, in kid-readable words. Optional so analyses stored
  // before these fields existed still serialize.
  threat_zh: z.string().optional(), threat_en: z.string().optional(), motif_zh: z.string().optional(), motif_en: z.string().optional(),
});
const analysisShape = z.object({
  version: z.number(), player_side: z.enum(["w", "b"]).nullable(), engine: z.string(), depth: z.number(), curve: z.array(z.number()),
  plies: z.array(z.object({
    ply_index: z.number(), eval_cp: z.number().nullable(), mate: z.number().nullable(), best_uci: z.string(),
    eval_before_cp: z.number().nullable().optional(), mate_before: z.number().nullable().optional(), best_line: z.array(z.string()).optional(),
  })),
  summary_zh: z.string(), summary_en: z.string(), highlights: z.array(insightShape), improvements: z.array(insightShape), created_at: z.string(),
});
const groupShape = z.object({ id: z.number(), name: z.string(), game_count: z.number() });
const recentGameShape = z.object({ id: z.number(), label: z.string(), status: z.string(), image_count: z.number(), competition_date: z.string(), group_id: z.number().nullable() });
const gameShape = z.object({
  id: z.number(), group_id: z.number().nullable(), white_name: z.string(), black_name: z.string(), white_name_confidence: z.number().nullable(), black_name_confidence: z.number().nullable(), names_confirmed: z.boolean(), white_rating: z.number().nullable(), black_rating: z.number().nullable(), event_name: z.string(), round_label: z.string(), board_label: z.string(), event_date: z.string(), result: resultSchema,
  status: z.enum(["draft", "scanning", "review", "confirmed", "analyzing", "analyzed", "failed"]),
  confirmed_by: z.string().nullable(), confirmed_at: z.string().nullable(), current_ply: z.number(),
  analysis_progress: z.number(), analysis_error: z.string(), analysis_message: z.string(), analysis_stale: z.boolean(), analysis_completed_unseen: z.boolean(),
  analysis_retry_count: z.number(), analysis_next_retry_at: z.string().nullable(), analysis_failure_kind: z.string(), scan_warning: z.string(), created_at: z.string(), updated_at: z.string(),
  images: z.array(imageShape), moves: z.array(moveShape), analysis: analysisShape.nullable(),
});
const eventPageGameShape = z.object({
  id: z.number(), white_name: z.string(), black_name: z.string(), event_date: z.string(), result: resultSchema,
  status: z.enum(["draft", "scanning", "review", "confirmed", "analyzing", "analyzed", "failed"]),
  moves: z.array(z.object({ move_number: z.number(), color: z.enum(["w", "b"]), san: z.string() })),
  analysis: analysisShape.nullable(),
});
const eventPageResponse = z.object({ event_date: z.string(), expected_count: z.number(), complete: z.boolean(), games: z.array(eventPageGameShape) });
const uploadShape = z.object({ id: z.string(), status: z.enum(["uploading", "processing", "complete", "failed"]), uploaded_count: z.number(), expected_images: z.number(), game_id: z.number().nullable(), error: z.string(), updated_at: z.string() });

function base64ToBytes(value: string) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
function safeJson<T>(text: string, fallback: T): T {
  try { return JSON.parse(text) as T; } catch { return fallback; }
}
function iso(value: Date | null) { return value ? value.toISOString() : null; }
function normalizeSan(value: string) {
  const cleaned = value.trim().replace(/[!?]+/g, "").replace(/0/g, "O").replace(/[+#]+$/g, "").replace(/\s+/g, "");
  // Castling is often handwritten in lowercase ("o-o"); it is the same move
  // as "O-O", not a different reading that needs a guess flag.
  return /^o-o(-o)?$/i.test(cleaned) ? cleaned.toUpperCase() : cleaned;
}
// Handwriting confusion pairs: substituting one for the other is cheap
// because a hurried scoresheet genuinely looks like both (N/K, b/d, c/e,
// 1/7, O/Q/0, S/5, Z/2, I/l/1, U/V, G/9). Case-only differences are cheap
// too — handwriting rarely distinguishes N from n reliably.
const CONFUSION_PAIRS = new Set(["nk", "bd", "ce", "17", "oq", "o0", "q0", "s5", "z2", "i1", "l1", "il", "uv", "g9", "a9", "x+", "rn"]);
function substitutionCost(a: string, b: string) {
  if (a === b) return 0;
  const la = a.toLowerCase(), lb = b.toLowerCase();
  if (la === lb) return 0.2;
  if (CONFUSION_PAIRS.has(la + lb) || CONFUSION_PAIRS.has(lb + la)) return 0.25;
  return 1;
}
function distance(a: string, b: string) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0] ?? 0; row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const old = row[j] ?? j;
      row[j] = Math.min((row[j] ?? j) + 1, (row[j - 1] ?? j - 1) + 1, prev + substitutionCost(a[i - 1]!, b[j - 1]!));
      prev = old;
    }
  }
  return row[b.length] ?? Math.max(a.length, b.length);
}
type ScoredMove = { san: string; score: number; exactRaw: boolean; exactAlt: boolean };
function scoredLegalMoves(chess: Chess, raw: string, alts: string[]): ScoredMove[] {
  const readingNorms = [raw, ...alts].map((reading) => normalizeSan(reading));
  // SAN list only (not verbose): UCI is derived when a branch is applied.
  return chess.moves().map((san) => {
    const norm = san.replace(/[+#]+$/, "");
    let score = 0;
    readingNorms.forEach((target, rank) => {
      const d = distance(target, norm);
      const denom = Math.max(target.length, norm.length, 1);
      let value = Math.max(0, 1 - d / denom) - rank * OCR_CONFIG.altPenaltyPerRank;
      if (target && norm.endsWith(target)) value += 0.08;
      if (target.slice(-2) === norm.slice(-2)) value += 0.05;
      score = Math.max(score, value);
    });
    return {
      san,
      score: Math.min(1, Math.max(0, score)),
      exactRaw: norm === readingNorms[0],
      exactAlt: readingNorms.slice(1).includes(norm),
    };
  }).sort((a, b) => b.score - a.score || a.san.localeCompare(b.san));
}
function inferredTerminalResult(rows: Array<{ fenAfter: string }>) {
  const last = rows.at(-1);
  if (!last) return null;
  try {
    const chess = new Chess(last.fenAfter);
    if (chess.isCheckmate()) return chess.turn() === "b" ? "1-0" as const : "0-1" as const;
    if (chess.isDraw()) return "1/2-1/2" as const;
  } catch {
    // Invalid review rows are blocked before confirmation; leave the recorded result unchanged here.
  }
  return null;
}
function flipTurnFen(fen: string): string | null {
  const parts = fen.split(" ");
  if (parts.length < 4) return null;
  parts[1] = parts[1] === "w" ? "b" : "w";
  parts[3] = "-"; // en-passant square belongs to the side that just moved
  try { return new Chess(parts.join(" ")).fen(); } catch { return null; }
}

type RebuildRow = { raw: string; alts?: string[]; adopted?: string; confidence: number; userConfirmed?: boolean; forceRaw?: boolean };
type RebuildPick = {
  adopted: string; uci: string; fenAfter: string; exactRaw: boolean; exactAlt: boolean;
  chainBreak: boolean; preservedConfirmed: boolean; score: number; gap: number;
  candidates: Array<{ san: string; score: number }>;
};

// Global legality repair (beam search) instead of per-ply greedy adoption.
//
// Greedy adoption fails exactly where real scoresheets fail: one misread or
// missed ply makes every later paper move illegal in the adopted position,
// so the tail degenerates into guesses even though the paper is mostly
// right. The beam keeps several candidate chains alive, scores each legal
// move against the paper reading AND the OCR's alternative readings with
// handwriting-confusion costs, and lets later exact readings vindicate an
// earlier non-obvious choice. A "pass" transition (flip the side to move,
// priced by passPenalty) models a missed/extra ply: if the paper move is
// exact for the other color, the chain resyncs there and the ply is marked
// chain_break instead of poisoning the rest of the game.
//
// Degrade-never-fail (owner principle): every row always yields a pick.
// Exact paper moves stay authoritative; anything else is a best-effort
// guess, yellow and unconfirmed. A terminal position with paper moves
// still to come keeps those rows as yellow chain-break picks frozen at the
// last position — correcting the move that ended the game early re-runs
// this rebuild and the tail re-derives itself. Red is reserved for a move
// the user explicitly forced (forceRaw).
function rebuild(rawMoves: RebuildRow[]) {
  type BeamState = { fen: string; score: number; picks: RebuildPick[] };
  let beam: BeamState[] = [{ fen: new Chess().fen(), score: 0, picks: [] }];
  for (const row of rawMoves) {
    const alts = row.alts ?? [];
    const prevBeam = beam;
    const next: BeamState[] = [];
    for (const state of beam) {
      const chess = new Chess(state.fen);
      const scored = scoredLegalMoves(chess, row.raw, alts);
      const candidates = scored.slice(0, OCR_CONFIG.candidateLimit).map((c) => ({ san: c.san, score: Math.round(c.score * 100) }));
      if (row.forceRaw) {
        next.push({ fen: state.fen, score: state.score, picks: [...state.picks, { adopted: row.raw, uci: "", fenAfter: state.fen, exactRaw: false, exactAlt: false, chainBreak: false, preservedConfirmed: false, score: 0, gap: 0, candidates }] });
        continue;
      }
      const requested = row.adopted ? scored.find((c) => normalizeSan(c.san) === normalizeSan(row.adopted!)) : undefined;
      const exactRaw = scored.find((c) => c.exactRaw);
      let branches: ScoredMove[];
      if (row.userConfirmed && requested) {
        branches = [requested];
      } else if (exactRaw) {
        // Exact paper move: keep it plus the single most plausible
        // alternative reading, so a later dead end can still vindicate a
        // misread without exploding the beam on every clear ply.
        branches = [exactRaw];
        const alternative = scored.find((c) => c.san !== exactRaw.san && c.score >= 0.75);
        if (alternative) branches.push(alternative);
        if (requested && !branches.includes(requested)) branches.push(requested);
      } else {
        branches = scored.slice(0, OCR_CONFIG.beamBranch);
        const exact = scored.find((c) => c.exactAlt);
        if (exact && !branches.includes(exact)) branches.push(exact);
        if (requested && !branches.includes(requested)) branches.push(requested);
      }
      for (const branch of branches) {
        const applied = chess.move(branch.san);
        const fenAfter = chess.fen();
        const branchUci = `${applied.from}${applied.to}${applied.promotion ?? ""}`;
        chess.undo();
        const exactBonus = branch.exactRaw ? 2 : branch.exactAlt ? 1.6 : 0;
        const stabilityBonus = requested && branch.san === requested.san && !row.userConfirmed ? 0.02 : 0;
        const gain = exactBonus + branch.score + stabilityBonus + (row.confidence - 0.5) * 0.1;
        next.push({
          fen: fenAfter,
          score: state.score + gain,
          picks: [...state.picks, {
            adopted: branch.san, uci: branchUci, fenAfter,
            exactRaw: branch.exactRaw, exactAlt: branch.exactAlt, chainBreak: false,
            preservedConfirmed: Boolean(row.userConfirmed && requested && branch.san === requested.san),
            score: branch.score,
            gap: scored.length > 1 ? branch.score - (scored.find((c) => c.san !== branch.san)?.score ?? 0) : 1,
            candidates,
          }],
        });
      }
      // Pass transition: the paper move belongs to the other color (a ply
      // was missed or double-recorded), or the position is terminal while
      // the paper continues. Only worth exploring when it rescues an exact
      // reading or when no legal move exists at all.
      const flippedFen = !exactRaw || !scored.length ? flipTurnFen(state.fen) : null;
      if (flippedFen && !(row.userConfirmed && requested)) {
        const flipped = new Chess(flippedFen);
        const flippedScored = scoredLegalMoves(flipped, row.raw, alts);
        const rescued = flippedScored.find((c) => c.exactRaw || c.exactAlt);
        if (rescued) {
          const after = new Chess(flippedFen);
          const applied = after.move(rescued.san);
          const rescuedUci = `${applied.from}${applied.to}${applied.promotion ?? ""}`;
          next.push({
            fen: after.fen(),
            score: state.score + (rescued.exactRaw ? 2 : 1.6) + rescued.score - OCR_CONFIG.passPenalty,
            picks: [...state.picks, {
              adopted: rescued.san, uci: rescuedUci, fenAfter: after.fen(),
              exactRaw: rescued.exactRaw, exactAlt: rescued.exactAlt, chainBreak: true,
              preservedConfirmed: false, score: rescued.score, gap: 0,
              candidates: flippedScored.slice(0, OCR_CONFIG.candidateLimit).map((c) => ({ san: c.san, score: Math.round(c.score * 100) })),
            }],
          });
        } else if (!scored.length) {
          // Terminal position, paper continues, no resync: keep the row as
          // a yellow chain-break pick frozen at this position. The game
          // stays complete and editable; fixing the early-ending move
          // re-derives the whole tail on the next rebuild.
          next.push({
            fen: state.fen,
            score: state.score - OCR_CONFIG.passPenalty,
            picks: [...state.picks, { adopted: row.raw, uci: "", fenAfter: state.fen, exactRaw: false, exactAlt: false, chainBreak: true, preservedConfirmed: false, score: 0, gap: 0, candidates }],
          });
        }
      }
    }
    // Prune: best score per resulting position, then the beam width.
    const byFen = new Map<string, BeamState>();
    for (const state of next) {
      const prior = byFen.get(state.fen);
      if (!prior || state.score > prior.score) byFen.set(state.fen, state);
    }
    const ranked = [...byFen.values()].sort((a, b) => b.score - a.score);
    // Drop chains that are hopelessly behind the leader; they only cost time.
    beam = ranked.filter((state) => state.score >= (ranked[0]?.score ?? 0) - 3).slice(0, OCR_CONFIG.beamWidth);
    if (!beam.length) {
      // Every chain died (e.g. an unflippable terminal position): freeze at
      // the previous best position and keep the row as a chain-break pick.
      const prior = prevBeam[0] ?? { fen: new Chess().fen(), score: 0, picks: [] as RebuildPick[] };
      beam = [{ fen: prior.fen, score: prior.score - OCR_CONFIG.passPenalty, picks: [...prior.picks, { adopted: row.raw, uci: "", fenAfter: prior.fen, exactRaw: false, exactAlt: false, chainBreak: true, preservedConfirmed: false, score: 0, gap: 0, candidates: [] }] }];
    }
  }
  const best = beam[0];
  const picks = best?.picks ?? [];
  return rawMoves.map((row, i) => {
    const pick = picks[i] ?? { adopted: row.adopted || row.raw, uci: "", fenAfter: new Chess().fen(), exactRaw: false, exactAlt: false, chainBreak: true, preservedConfirmed: false, score: 0, gap: 0, candidates: [] };
    if (row.forceRaw) {
      return { adopted: row.raw, confidence: row.confidence, reviewStatus: "red" as const, candidates: pick.candidates, fenAfter: pick.fenAfter, uci: "", userConfirmed: true, chainBreak: false };
    }
    const exactClear = pick.exactRaw && !pick.chainBreak && row.confidence >= OCR_CONFIG.exactConfidence;
    const isGuess = !pick.exactRaw && !pick.preservedConfirmed;
    // Everything not green is yellow: a guess the owner confirms or fixes.
    // (likelyScore/likelyGap remain in config for candidate ranking display.)
    const reviewStatus = pick.preservedConfirmed || exactClear ? "green" as const : "yellow" as const;
    const confidence = isGuess || pick.chainBreak ? Math.min(row.confidence, OCR_CONFIG.guessConfidenceCap) : row.confidence;
    return {
      adopted: pick.adopted,
      confidence,
      reviewStatus,
      candidates: pick.candidates,
      fenAfter: pick.fenAfter,
      uci: pick.uci,
      userConfirmed: pick.preservedConfirmed || exactClear,
      chainBreak: pick.chainBreak,
    };
  });
}

async function serializeGame(ctx: Ctx, game: typeof schema.games.$inferSelect) {
  const db = ctx.db<typeof schema>();
  const [imageRows, moveRows, analysisRows] = await Promise.all([
    db.select().from(schema.scoresheetImages).where(eq(schema.scoresheetImages.gameId, game.id)).orderBy(asc(schema.scoresheetImages.sortOrder)),
    db.select().from(schema.moves).where(eq(schema.moves.gameId, game.id)).orderBy(asc(schema.moves.plyIndex)),
    db.select().from(schema.analyses).where(eq(schema.analyses.gameId, game.id)).orderBy(desc(schema.analyses.id)).limit(1),
  ]);
  const images = await Promise.all(imageRows.map(async (image) => ({ id: image.id, url: await ctx.blobs.getUrl(image.blobKey), width: image.width, height: image.height, sort_order: image.sortOrder })));
  const latest = analysisRows[0];
  const result = inferredTerminalResult(moveRows) ?? game.result as "1-0" | "0-1" | "1/2-1/2" | "*";
  return {
    id: game.id, group_id: game.groupId, white_name: game.whiteName, black_name: game.blackName, white_name_confidence: game.whiteNameConfidence, black_name_confidence: game.blackNameConfidence, names_confirmed: game.namesConfirmed, white_rating: game.whiteRating, black_rating: game.blackRating, event_name: game.eventName, round_label: game.roundLabel, board_label: game.boardLabel, event_date: game.eventDate, result,
    status: game.status as "draft" | "scanning" | "review" | "confirmed" | "analyzing" | "analyzed" | "failed",
    confirmed_by: game.confirmedBy, confirmed_at: iso(game.confirmedAt), current_ply: game.currentPly,
    analysis_progress: game.analysisProgress, analysis_error: game.analysisError, analysis_message: game.analysisMessage,
    analysis_stale: game.status === "analyzing" && Boolean(!game.analysisHeartbeatAt || Date.now() - game.analysisHeartbeatAt.getTime() > ANALYSIS_STALE_MS),
    analysis_completed_unseen: game.analysisCompletedUnseen,
    analysis_retry_count: game.analysisRetryCount,
    analysis_next_retry_at: iso(game.analysisNextRetryAt),
    analysis_failure_kind: game.analysisFailureKind, scan_warning: game.scanWarning,
    created_at: game.createdAt.toISOString(), updated_at: game.updatedAt.toISOString(),
    images,
    moves: (() => {
      const reviewPosition = new Chess();
      return moveRows.map((m, index) => {
        const candidates = safeJson<Array<{ san: string; score: number }>>(m.candidatesJson, []);
        const allLegalMoves = reviewPosition.moves();
        try { reviewPosition.move(m.adopted); } catch { /* Keep the position at the last legal ply. */ }
        // A best-effort guess: a legal move was filled in that is neither the
        // paper text nor a choice the user confirmed.
        const isGuess = Boolean(m.uci) && !m.userConfirmed && normalizeSan(m.adopted) !== normalizeSan(m.raw);
        // This move checkmates, yet the scoresheet still has moves after it:
        // the adoption itself is suspect and correcting it unfreezes the tail.
        let terminalWithContinuation = false;
        if (m.uci && index < moveRows.length - 1) {
          try { terminalWithContinuation = new Chess(m.fenAfter).isCheckmate(); } catch { terminalWithContinuation = false; }
        }
        return { id: m.id, ply_index: m.plyIndex, move_number: m.moveNumber, color: m.color as "w" | "b", raw: m.raw, adopted: m.adopted, confidence: m.confidence, review_status: m.reviewStatus as "green" | "yellow" | "red", raw_legal: candidates.some((candidate) => normalizeSan(candidate.san) === normalizeSan(m.raw)), source_image_id: m.sourceImageId, source_y: m.sourceY, candidates, all_legal_moves: allLegalMoves, fen_after: m.fenAfter, uci: m.uci, user_confirmed: m.userConfirmed, is_manual: m.isManual, is_guess: isGuess, terminal_with_continuation: terminalWithContinuation, chain_break: m.chainBreak };
      });
    })(),
    // A move edit returns the game to review. Never present the previous engine
    // result against a position that may have changed; it becomes visible again
    // only after a fresh analysis completes and the status returns to analyzed.
    analysis: game.status === "analyzed" && latest ? (() => {
      const plies = safeJson<EnginePlyInput[]>(latest.pliesJson, []);
      const playerSide = PLAYER_NAME_PATTERN.test(game.whiteName) ? "w" as const : PLAYER_NAME_PATTERN.test(game.blackName) ? "b" as const : null;
      return { version: plies.some((ply) => ply.eval_before_cp !== undefined || ply.mate_before !== undefined) ? 2 : 1, player_side: playerSide, engine: latest.engine, depth: latest.depth, curve: safeJson(latest.curveJson, []), plies, summary_zh: latest.summaryZh, summary_en: latest.summaryEn, highlights: safeJson(latest.highlightsJson, []), improvements: safeJson(latest.improvementsJson, []), created_at: latest.createdAt.toISOString() };
    })() : null,
  };
}

const ocrSchema = z.object({
  headers: z.object({
    white_name: z.string(), black_name: z.string(), event_date: z.string(),
    white_confidence: z.number().min(0).max(1), black_confidence: z.number().min(0).max(1), event_date_confidence: z.number().min(0).max(1),
  }),
  rows: z.array(z.object({
    page_index: z.number().int().nonnegative(), move_number: z.number().int().positive(),
    white_raw: z.string(), black_raw: z.string(), white_confidence: z.number().min(0).max(1), black_confidence: z.number().min(0).max(1), row_y: z.number().min(0).max(1),
    // Alternative readings for genuinely ambiguous handwriting, most
    // plausible first. The model transcribes ink only; legality repair
    // (beam search) decides which reading fits the game.
    white_alts: z.array(z.string()).max(3).default([]), black_alts: z.array(z.string()).max(3).default([]),
  })),
  notes: z.string(),
});

const PLAYER_NAME_CONFIDENCE_MIN = OCR_CONFIG.exactConfidence;
function recognizedName(value: string, confidence: number) {
  const cleaned = value.trim().replace(/\s+/g, " ");
  return cleaned && confidence >= PLAYER_NAME_CONFIDENCE_MIN ? cleaned.slice(0, 80) : "";
}
function recognizedCompetitionDate(value: string, confidence: number) {
  if (confidence < OCR_CONFIG.dateConfidence) return "";
  const match = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return "";
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day ? value.trim() : "";
}

async function processUploadedSession(ctx: Ctx, sessionId: string) {
  const db = ctx.db<typeof schema>();
  const session = (await db.select().from(schema.uploadSessions).where(eq(schema.uploadSessions.id, sessionId)).limit(1))[0];
  if (!session) return { ok: false as const, error: "上传任务不存在。" };
  if (session.gameId) return { ok: true as const, game_id: session.gameId };
  const uploaded = await db.select().from(schema.uploadImages).where(eq(schema.uploadImages.sessionId, sessionId)).orderBy(asc(schema.uploadImages.imageIndex));
  if (uploaded.length !== session.expectedImages) return { ok: false as const, error: "照片还没有上传完整。" };
  if (uploaded.some((image) => !image.transcriptJson)) return { ok: false as const, error: "还有照片没有完成识别，请从断点继续。" };

  let gameId: number | null = null;
  try {
    // Degrade, never fail: a page whose transcript is missing/corrupt/empty
    // (illegible photo, OCR exhausted its retries) contributes no moves and
    // a warning, but the rest of the game still assembles into an editable
    // review. Recognition failure is not an acceptable outcome; a yellow
    // move or a manual补录 is.
    const emptyTranscript: z.infer<typeof ocrSchema> = {
      headers: { white_name: "", black_name: "", event_date: "", white_confidence: 0, black_confidence: 0, event_date_confidence: 0 },
      rows: [], notes: "",
    };
    const transcripts = uploaded.map((image) => safeJson<z.infer<typeof ocrSchema> | null>(image.transcriptJson, null) ?? emptyTranscript);
    const unreadPages = transcripts
      .map((transcript, i) => transcript.rows.some((row) => row.white_raw.trim() || row.black_raw.trim()) ? null : i + 1)
      .filter((page): page is number => page !== null);
    const strongestWhite = transcripts.map((item) => item.headers).sort((a, b) => b.white_confidence - a.white_confidence)[0];
    const strongestBlack = transcripts.map((item) => item.headers).sort((a, b) => b.black_confidence - a.black_confidence)[0];
    const strongestDate = transcripts.map((item) => item.headers).sort((a, b) => b.event_date_confidence - a.event_date_confidence)[0];
    const suppliedWhite = session.whiteName.trim();
    const suppliedBlack = session.blackName.trim();
    const whiteName = suppliedWhite || recognizedName(strongestWhite?.white_name ?? "", strongestWhite?.white_confidence ?? 0);
    const blackName = suppliedBlack || recognizedName(strongestBlack?.black_name ?? "", strongestBlack?.black_confidence ?? 0);
    const competitionDate = session.eventDate || recognizedCompetitionDate(strongestDate?.event_date ?? "", strongestDate?.event_date_confidence ?? 0);
    const inserted = await db.insert(schema.games).values({
      whiteName,
      blackName,
      whiteNameConfidence: suppliedWhite ? null : strongestWhite?.white_confidence ?? null,
      blackNameConfidence: suppliedBlack ? null : strongestBlack?.black_confidence ?? null,
      namesConfirmed: Boolean(suppliedWhite && suppliedBlack),
      eventDate: competitionDate,
      result: session.result,
      status: "scanning",
    }).returning({ id: schema.games.id });
    gameId = inserted[0]?.id ?? null;
    if (!gameId) throw new Error("game creation failed");
    const createdGameId = gameId;

    const imageIds: number[] = [];
    for (const image of uploaded) {
      const rows = await db.insert(schema.scoresheetImages).values({ gameId: createdGameId, blobKey: image.blobKey, mimeType: image.mimeType, width: image.width, height: image.height, sortOrder: image.imageIndex }).returning({ id: schema.scoresheetImages.id });
      imageIds.push(rows[0]!.id);
    }

    const allRows = transcripts.flatMap((transcript, pageIndex) => transcript.rows.map((row) => ({ ...row, page_index: pageIndex })))
      .sort((a, b) => a.page_index - b.page_index || a.move_number - b.move_number);
    const byPageAndNumber = new Map<string, (typeof allRows)[number]>();
    for (const row of allRows) {
      const key = `${row.page_index}:${row.move_number}`;
      const prior = byPageAndNumber.get(key);
      if (!prior || row.white_confidence + row.black_confidence > prior.white_confidence + prior.black_confidence) byPageAndNumber.set(key, row);
    }
    // A continuation scoresheet page often restarts its printed move numbers
    // at 1. When a later page's first number does not continue the previous
    // page's numbering, shift that page by the previous page's last number so
    // the assembled game keeps one continuous move-number sequence.
    const sortedUnique = [...byPageAndNumber.values()].sort((a, b) => a.page_index - b.page_index || a.move_number - b.move_number);
    const pageShift = new Map<number, number>();
    let prevOriginalMax = -Infinity;
    let prevAdjustedMax = 0;
    for (const row of sortedUnique) {
      if (!pageShift.has(row.page_index)) {
        pageShift.set(row.page_index, prevOriginalMax !== -Infinity && row.move_number <= prevOriginalMax ? prevAdjustedMax : 0);
      }
      prevOriginalMax = Math.max(prevOriginalMax, row.move_number);
      prevAdjustedMax = Math.max(prevAdjustedMax, row.move_number + (pageShift.get(row.page_index) ?? 0));
    }
    const rawRows: Array<{ raw: string; alts: string[]; confidence: number; page: number; y: number; moveNumber: number; color: "w" | "b" }> = [];
    for (const row of sortedUnique) {
      const moveNumber = row.move_number + (pageShift.get(row.page_index) ?? 0);
      if (row.white_raw.trim()) rawRows.push({ raw: row.white_raw.trim(), alts: (row.white_alts ?? []).map((alt) => alt.trim()).filter(Boolean), confidence: row.white_confidence, page: row.page_index, y: row.row_y, moveNumber, color: "w" });
      if (row.black_raw.trim()) rawRows.push({ raw: row.black_raw.trim(), alts: (row.black_alts ?? []).map((alt) => alt.trim()).filter(Boolean), confidence: row.black_confidence, page: row.page_index, y: row.row_y, moveNumber, color: "b" });
    }
    // Zero readable moves still produces an editable game (photos attached,
    // manual add-move available) instead of an error.
    const rebuilt = rebuild(rawRows);
    if (rawRows.length) {
      await db.insert(schema.moves).values(rawRows.map((row, i) => {
        const built = rebuilt[i]!;
        return { gameId: createdGameId, plyIndex: i, moveNumber: row.moveNumber, color: row.color, raw: row.raw, adopted: built.adopted, confidence: built.confidence, reviewStatus: built.reviewStatus, sourceImageId: imageIds[Math.min(row.page, imageIds.length - 1)] ?? null, sourceY: row.y, candidatesJson: JSON.stringify(built.candidates), fenAfter: built.fenAfter, uci: built.uci, userConfirmed: built.userConfirmed, altsJson: JSON.stringify(row.alts), chainBreak: built.chainBreak };
      }));
    }
    const chainBreaks = rebuilt.filter((built) => built.chainBreak).length;
    const warnings: string[] = [];
    if (unreadPages.length) warnings.push(`第 ${unreadPages.join("、")} 张照片没有读出走法，已先生成可编辑棋谱；请对照原图手动补录缺失的走法。`);
    if (!rawRows.length) warnings.push("这盘棋暂时没有读出任何走法，照片已保存；可以在校对页手动添加走法，或删掉后换更清楚的照片重拍。");
    if (chainBreaks) warnings.push(`有 ${chainBreaks} 处走法链断裂（疑似漏记、记错或将死后多记），已标黄待确认；从断裂处往后的走法已继续组装。`);
    await db.update(schema.games).set({ status: "review", currentPly: 0, scanWarning: warnings.join(" "), updatedAt: new Date() }).where(eq(schema.games.id, createdGameId));
    // Transcripts are cached and the game exists; the transient photo bytes
    // have served their purpose.
    await db.update(schema.uploadImages).set({ imageBase64: "" }).where(eq(schema.uploadImages.sessionId, sessionId));
    await db.update(schema.uploadSessions).set({ status: "complete", gameId: createdGameId, taskId: null, error: "", updatedAt: new Date() }).where(eq(schema.uploadSessions.id, sessionId));
    ctx.invalidateQueries();
    return { ok: true as const, game_id: createdGameId };
  } catch (error) {
    console.error("scoresheet transcript assembly failed", error instanceof Error ? error.message : String(error));
    if (gameId) {
      // Assembly broke midway (storage error, not an unreadable scoresheet):
      // keep whatever partial game exists as an editable review with a
      // warning rather than deleting it and reporting failure.
      await db.update(schema.games).set({ status: "review", scanWarning: "组装时中断，棋谱可能不完整；照片已保存，请对照原图补齐缺失走法。", updatedAt: new Date() }).where(eq(schema.games.id, gameId));
      await db.update(schema.uploadSessions).set({ status: "complete", gameId, taskId: null, error: "", updatedAt: new Date() }).where(eq(schema.uploadSessions.id, sessionId));
      ctx.invalidateQueries();
      return { ok: true as const, game_id: gameId };
    }
    await db.update(schema.uploadSessions).set({ status: "failed", gameId: null, taskId: null, error: "棋谱暂时没有存入。照片已保存，点重试即可，不需要重新选照片。", updatedAt: new Date() }).where(eq(schema.uploadSessions.id, sessionId));
    ctx.invalidateQueries();
    return { ok: false as const, error: "棋谱暂时没有存入，照片已保存，可直接重试。" };
  }
}

// One page of OCR. Runs only inside the background worker now — never inside
// a client request — so a slow page cannot hold a mobile connection open,
// get killed by a gateway timeout, and report a false failure while the
// server actually finished (lost finalize responses). The timeout scales
// with photo size (see OCR_CONFIG); the worker retries with backoff and
// finally degrades the page to an empty transcript.
type OcrFailureKind = "timeout" | "empty" | "schema" | "other";
class OcrFailure extends Error {
  constructor(readonly kind: OcrFailureKind, message: string) { super(message); }
}

function ocrPrompt(attempt: number) {
  const base = "Read the WHITE and BLACK player-name fields and the DATE field at the top of this chess scoresheet, then transcribe every visible handwritten chess move exactly as written. Player names and date must come only from their labeled header fields. Normalize a fully legible date to YYYY-MM-DD; otherwise return an empty event_date with low confidence. Do not infer missing date parts, names, or correct uncertain chess notation — transcribe the ink, not the chess you expect. Keep blank move cells blank. page_index must be 0. row_y is the vertical center of that move-number row as a fraction from 0 at the image top to 1 at the bottom. When a move's handwriting is genuinely ambiguous between two or three readings, put your best reading in white_raw/black_raw and the other plausible readings, most plausible first, in white_alts/black_alts; leave the alts empty when the writing is clear. Never invent alternative readings for clear writing.";
  return attempt === 0 ? base
    : `${base} The move table is the main content of this photo: work through every numbered row in order, including rows in a second column if the sheet has one, and return a row for each move number that has any handwriting.`;
}

async function transcribeScoresheetPageOnce(ctx: Ctx, image: { data_base64: string; mime_type: "image/jpeg" | "image/png"; width: number; height: number; filename: string }, imageIndex: number, attempt: number) {
  try {
    const transcript = await ctx.inference.complete(ocrPrompt(attempt), {
      schema: ocrSchema,
      images: [{ dataBase64: image.data_base64, mimeType: image.mime_type, filename: image.filename, caption: `Scoresheet page ${imageIndex + 1}` }],
      timeout_secs: ocrTimeoutSecs(image.width, image.height),
    });
    if (!transcript.rows.some((row) => row.white_raw.trim() || row.black_raw.trim())) throw new OcrFailure("empty", "no moves found");
    return transcript;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const kind: OcrFailureKind = error instanceof OcrFailure ? error.kind
      : InferenceSchemaError.is(error) ? "schema"
      : /timeout|timed out|deadline/i.test(message) ? "timeout" : "other";
    console.error("scoresheet page transcription attempt failed", { imageIndex, attempt, kind, message });
    throw new OcrFailure(kind, message);
  }
}

const emptyPageTranscript = () => JSON.stringify({
  headers: { white_name: "", black_name: "", event_date: "", white_confidence: 0, black_confidence: 0, event_date_confidence: 0 },
  rows: [], notes: "page degraded: no readable moves",
});

// Background OCR for one session: recognize every page that has saved bytes
// and no transcript yet (pages in parallel), cache each transcript, then
// assemble. A page that exhausts its attempts degrades to an empty
// transcript so assembly always produces an editable game with a warning
// naming the unread page — recognition never fails the whole scoresheet.
async function runOcrSession(ctx: Ctx, sessionId: string) {
  const db = ctx.db<typeof schema>();
  const session = (await db.select().from(schema.uploadSessions).where(eq(schema.uploadSessions.id, sessionId)).limit(1))[0];
  if (!session) return { ok: false as const, error: "上传任务不存在。" };
  if (session.gameId) return { ok: true as const, game_id: session.gameId };
  const images = await db.select().from(schema.uploadImages).where(eq(schema.uploadImages.sessionId, sessionId)).orderBy(asc(schema.uploadImages.imageIndex));
  const pending = images.filter((image) => !image.transcriptJson);
  await Promise.all(pending.map(async (image) => {
    const pageWhere = and(eq(schema.uploadImages.sessionId, sessionId), eq(schema.uploadImages.imageIndex, image.imageIndex));
    if (!image.imageBase64) {
      // Legacy session saved before background OCR existed: no bytes to
      // recognize from. Degrade this page; the warning tells the owner.
      await db.update(schema.uploadImages).set({ transcriptJson: emptyPageTranscript(), ocrStartedAt: null }).where(pageWhere);
      return;
    }
    await db.update(schema.uploadImages).set({ ocrStartedAt: new Date() }).where(pageWhere);
    let transcriptJson = "";
    for (let attempt = 0; attempt < OCR_CONFIG.maxAttemptsPerPage && !transcriptJson; attempt++) {
      if (attempt > 0) {
        const backoff = OCR_CONFIG.retryBackoffMs[Math.min(attempt - 1, OCR_CONFIG.retryBackoffMs.length - 1)] ?? 0;
        if (backoff) await new Promise((resolve) => setTimeout(resolve, backoff));
      }
      try {
        const transcript = await transcribeScoresheetPageOnce(ctx, {
          data_base64: image.imageBase64,
          mime_type: image.mimeType === "image/png" ? "image/png" : "image/jpeg",
          width: image.width, height: image.height, filename: image.filename,
        }, image.imageIndex, attempt);
        transcriptJson = JSON.stringify(transcript);
      } catch {
        // Retry inside the worker; the client is not waiting on this.
      }
    }
    await db.update(schema.uploadImages).set({
      transcriptJson: transcriptJson || emptyPageTranscript(),
      imageBase64: "",
      ocrStartedAt: null,
    }).where(pageWhere);
    const done = (await db.select().from(schema.uploadImages).where(eq(schema.uploadImages.sessionId, sessionId)))
      .filter((row) => Boolean(row.transcriptJson)).length;
    await db.update(schema.uploadSessions).set({ uploadedCount: done, updatedAt: new Date() }).where(eq(schema.uploadSessions.id, sessionId));
    ctx.invalidateQueries();
  }));
  return processUploadedSession(ctx, sessionId);
}

// Queue background OCR and return immediately. The run token in task_id
// lets a later watchdog tell a live worker from a dead one and prevents a
// superseded worker from assembling twice.
async function spawnOcrWorker(ctx: Ctx, sessionId: string) {
  const db = ctx.db<typeof schema>();
  const runToken = crypto.randomUUID();
  await db.update(schema.uploadSessions).set({ status: "processing", taskId: runToken, error: "", updatedAt: new Date() }).where(eq(schema.uploadSessions.id, sessionId));
  const task = await ctx.agent.spawnTask(
    `Run background scoresheet OCR for upload session ${sessionId}. Call processOcrSession exactly once with session_id "${sessionId}" and run_token "${runToken}". Do not transcribe the chess game yourself.`,
    { expectsAction: "processOcrSession", dedupeKey: `ocr-${sessionId}-${runToken}` },
  );
  if (!task.ok) {
    // Keep the session processing with no live worker; the workspace
    // watchdog respawns it (throttled) instead of surfacing a failure.
    await db.update(schema.uploadSessions).set({ taskId: null, updatedAt: new Date() }).where(eq(schema.uploadSessions.id, sessionId));
  }
  ctx.invalidateQueries();
  return task.ok;
}

// Recovery sweep, run on workspace reads:
// - every page transcribed but finalize lost -> assemble now (fast, local).
// - every photo saved but OCR worker dead/never started -> respawn it.
// - photos never all arrived and the client vanished -> mark resumable
//   failed (the missing photo itself is the blocker, not recognition).
async function finalizeTranscribedSessions(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const pending = await db.select().from(schema.uploadSessions)
    .where(ne(schema.uploadSessions.status, "complete"))
    .orderBy(desc(schema.uploadSessions.updatedAt))
    .limit(10);
  const gameIds: number[] = [];
  for (const session of pending) {
    if (session.gameId) continue;
    const images = await db.select().from(schema.uploadImages).where(eq(schema.uploadImages.sessionId, session.id));
    const allTranscribed = images.length === session.expectedImages && images.every((image) => Boolean(image.transcriptJson));
    if (allTranscribed) {
      try {
        const processed = await processUploadedSession(ctx, session.id);
        if (processed.ok) gameIds.push(processed.game_id);
      } catch (error) {
        console.error("stuck upload recovery failed", session.id, error instanceof Error ? error.message : String(error));
      }
      continue;
    }
    const allSaved = images.length === session.expectedImages;
    const ageMs = Date.now() - session.updatedAt.getTime();
    if (allSaved) {
      // Only sessions that were actively recognizing get an automatic
      // respawn. A "failed" session stays put until the owner retries:
      // auto-reviving old failed uploads could assemble a duplicate of a
      // game that was already imported another way.
      const workerDead = session.status !== "failed" && !session.taskId && ageMs > OCR_CONFIG.respawnMinIntervalMs;
      const workerStale = session.status === "processing" && Boolean(session.taskId) && ageMs > OCR_WORKER_STALE_MS;
      if (workerDead || workerStale) await spawnOcrWorker(ctx, session.id);
      continue;
    }
    if ((session.status === "uploading" || session.status === "processing") && ageMs > UPLOAD_INCOMPLETE_STALE_MS) {
      const done = images.filter((image) => Boolean(image.transcriptJson)).length;
      await db.update(schema.uploadSessions).set({
        status: "failed",
        uploadedCount: done,
        error: `照片没有传完（已收到 ${images.length}/${session.expectedImages} 张）。重新选择原照片可从断点继续，已识别的不会重跑。`,
        updatedAt: new Date(),
      }).where(eq(schema.uploadSessions.id, session.id));
      ctx.invalidateQueries();
    }
  }
  return { finalized: gameIds.length, game_ids: gameIds };
}

const ANALYSIS_STALE_MS = 180_000;
const ANALYSIS_MAX_AUTOMATIC_RETRIES = 3;
const ANALYSIS_RETRY_DELAYS_MS = [2_000, 5_000, 10_000] as const;
const ANALYSIS_BATCH_SIZE = 3;

type AnalysisFailure = { kind: "transient" | "deterministic"; userMessage: string };

function classifyAnalysisFailure(error: unknown): AnalysisFailure {
  const message = error instanceof Error ? error.message : String(error);
  const normalized = message.toLowerCase();
  if (/invalid fen|illegal move|棋谱|长度不一致|cannot find module|module not found|enoent|stockfish.*(?:missing|not found)|engine.*(?:missing|not found)/i.test(message)) {
    return { kind: "deterministic", userMessage: /fen|move|棋谱|长度/i.test(message) ? "棋谱数据无法交给引擎分析，请返回校对页检查走法。" : "服务器缺少 Stockfish 引擎，无法继续分析。" };
  }
  // Standalone deployments bring their own model key: a missing/invalid
  // key or unknown model will not fix itself, so fail fast and say where
  // to look. (The space runtime's inference errors never match these.)
  if (/no ai provider is configured|request failed \((?:400|401|403|404)\)/i.test(message)) {
    return { kind: "deterministic", userMessage: "AI 模型配置有问题（provider、API key 或模型名），请检查服务器环境变量后重试。 / AI provider configuration problem: check AI_PROVIDER, AI_API_KEY, and AI_MODEL on the server." };
  }
  if (/timeout|timed out|deadline|sigterm|sigkill|killed|terminated|worker.*(?:exit|closed)|unexpected exit|connection closed|out of memory|oom|did not start|network|fetch failed|temporar|request failed \((?:408|409|425|429|5\d\d)\)/i.test(normalized)) {
    return { kind: "transient", userMessage: "后台分析进程暂时中断。" };
  }
  return { kind: "deterministic", userMessage: "分析遇到无法自动恢复的错误，请检查棋谱后手动重试。" };
}

function retryDelayMs(retryNumber: number) {
  return ANALYSIS_RETRY_DELAYS_MS[Math.max(0, Math.min(ANALYSIS_RETRY_DELAYS_MS.length - 1, retryNumber - 1))]!;
}

async function spawnAnalysisWorker(ctx: Ctx, gameId: number, nextIndex: number, runToken: string, retryNumber: number) {
  return await ctx.agent.spawnTask(
    `Resume the server-side Stockfish job for game ${gameId} from its persisted checkpoint at ply ${nextIndex}. Call processAnalysisJob exactly once with game_id ${gameId} and run_token "${runToken}". Do not analyze the chess game yourself.`,
    { expectsAction: "processAnalysisJob", dedupeKey: `stockfish-${gameId}-${runToken}-retry-${retryNumber}-ply-${nextIndex}` },
  );
}

async function markAnalysisFailed(ctx: Ctx, gameId: number, failure: AnalysisFailure, retryCount: number) {
  const db = ctx.db<typeof schema>();
  const exhausted = failure.kind === "transient" && retryCount >= ANALYSIS_MAX_AUTOMATIC_RETRIES;
  const message = exhausted
    ? "后台分析自动重试 3 次后仍未完成。已保留完成的进度，请手动重试。"
    : failure.userMessage;
  await db.update(schema.games).set({
    status: "confirmed",
    analysisError: message,
    analysisMessage: "",
    analysisHeartbeatAt: new Date(),
    analysisNextRetryAt: null,
    analysisFailureKind: failure.kind,
    analysisRunToken: null,
    updatedAt: new Date(),
  }).where(eq(schema.games.id, gameId));
  ctx.invalidateQueries();
  return message;
}

async function recoverInterruptedAnalysisJobs(ctx: Ctx, includeLegacy = false) {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  if (includeLegacy) {
    const legacy = await db.select().from(schema.games).where(eq(schema.games.status, "confirmed"));
    for (const game of legacy) {
      if (game.confirmedAt && game.analysisProgress > 0 && /后台中断|中断了/.test(game.analysisError)) {
        await db.update(schema.games).set({
          status: "analyzing",
          analysisError: "",
          analysisMessage: "检测到上次后台中断，准备自动恢复",
          analysisRetryCount: 1,
          analysisNextRetryAt: new Date(0),
          analysisFailureKind: "transient",
          analysisRunToken: null,
          analysisHeartbeatAt: null,
          updatedAt: now,
        }).where(eq(schema.games.id, game.id));
      }
    }
  }

  const analyzing = await db.select().from(schema.games).where(eq(schema.games.status, "analyzing"));
  let freshActive = analyzing.filter((game) => game.analysisHeartbeatAt && now.getTime() - game.analysisHeartbeatAt.getTime() <= ANALYSIS_STALE_MS).length;
  let queued = 0;
  let waiting = 0;
  let failed = 0;

  for (const snapshot of analyzing) {
    const game = (await db.select().from(schema.games).where(eq(schema.games.id, snapshot.id)).limit(1))[0];
    if (!game || game.status !== "analyzing") continue;
    const fresh = Boolean(game.analysisHeartbeatAt && now.getTime() - game.analysisHeartbeatAt.getTime() <= ANALYSIS_STALE_MS);
    if (fresh) continue;
    if (game.analysisNextRetryAt && game.analysisNextRetryAt.getTime() > now.getTime()) { waiting += 1; continue; }
    if (game.analysisRetryCount >= ANALYSIS_MAX_AUTOMATIC_RETRIES) {
      await markAnalysisFailed(ctx, game.id, { kind: "transient", userMessage: "" }, game.analysisRetryCount);
      failed += 1;
      continue;
    }

    // First detection only schedules the retry. A later watchdog pass claims
    // it after the backoff, so an interrupted process cannot cause a hot loop.
    if (!game.analysisNextRetryAt) {
      const retryNumber = game.analysisRetryCount + 1;
      await db.update(schema.games).set({
        analysisRetryCount: retryNumber,
        analysisNextRetryAt: new Date(now.getTime() + retryDelayMs(retryNumber)),
        analysisFailureKind: "transient",
        analysisRunToken: null,
        analysisHeartbeatAt: null,
        analysisMessage: `后台中断，正在自动重试（第 ${retryNumber} 次）`,
        analysisError: "",
        updatedAt: now,
      }).where(eq(schema.games.id, game.id));
      waiting += 1;
      continue;
    }

    if (freshActive >= 2) {
      await db.update(schema.games).set({
        analysisMessage: `后台中断，正在自动重试（第 ${game.analysisRetryCount} 次）· 等待分析槽位`,
        analysisNextRetryAt: new Date(now.getTime() + 15_000),
        updatedAt: now,
      }).where(eq(schema.games.id, game.id));
      waiting += 1;
      continue;
    }

    const retryNumber = game.analysisRetryCount;
    const runToken = crypto.randomUUID();
    await db.update(schema.games).set({
      analysisNextRetryAt: null,
      analysisFailureKind: "transient",
      analysisRunToken: runToken,
      analysisHeartbeatAt: now,
      analysisMessage: `后台中断，正在自动重试（第 ${retryNumber} 次）`,
      analysisError: "",
      updatedAt: now,
    }).where(eq(schema.games.id, game.id));
    const partial = safeJson<EnginePlyInput[]>(game.analysisPartialJson, []);
    const task = await spawnAnalysisWorker(ctx, game.id, partial.length, runToken, retryNumber);
    if (task.ok) {
      await db.update(schema.games).set({ analysisTaskId: task.taskId, updatedAt: new Date() }).where(eq(schema.games.id, game.id));
      freshActive += 1;
      queued += 1;
    } else if (retryNumber >= ANALYSIS_MAX_AUTOMATIC_RETRIES) {
      await markAnalysisFailed(ctx, game.id, { kind: "transient", userMessage: "" }, retryNumber);
      failed += 1;
    } else {
      const nextRetry = retryNumber + 1;
      await db.update(schema.games).set({
        analysisRetryCount: nextRetry,
        analysisRunToken: null,
        analysisHeartbeatAt: null,
        analysisNextRetryAt: new Date(Date.now() + retryDelayMs(nextRetry)),
        analysisMessage: `后台中断，正在自动重试（第 ${nextRetry} 次）`,
        updatedAt: new Date(),
      }).where(eq(schema.games.id, game.id));
      waiting += 1;
    }
  }
  if (queued || waiting || failed) ctx.invalidateQueries();
  return { queued, waiting, failed };
}

function evaluationScore(evalCp: number | null | undefined, mate: number | null | undefined) {
  if (mate !== null && mate !== undefined) return mate > 0 ? 100_000 - Math.min(999, mate) : -100_000 - Math.max(-999, mate);
  return evalCp ?? 0;
}

function uciLineToSan(fen: string, line: string[], limit = 4) {
  const chess = new Chess(fen);
  const san: string[] = [];
  for (const uci of line.slice(0, limit)) {
    const match = uci.match(/^([a-h][1-8])([a-h][1-8])([qrbn])?$/i);
    if (!match) break;
    try {
      const move = chess.move({ from: match[1]!, to: match[2]!, promotion: match[3]?.toLowerCase() });
      san.push(move.san);
    } catch { break; }
  }
  return san;
}

function severityForLoss(lossCp: number, mateSwing: boolean): "inaccuracy" | "mistake" | "blunder" | "critical" {
  if (mateSwing || lossCp >= 800) return "critical";
  if (lossCp >= 300) return "blunder";
  if (lossCp >= 100) return "mistake";
  return "inaccuracy";
}

async function completeAnalysis(ctx: Ctx, gameId: number, depth: number, plies: EnginePlyInput[]) {
  const db = ctx.db<typeof schema>();
  const game = (await db.select().from(schema.games).where(eq(schema.games.id, gameId)).limit(1))[0];
  const moveRows = await db.select().from(schema.moves).where(eq(schema.moves.gameId, gameId)).orderBy(asc(schema.moves.plyIndex));
  if (!game?.confirmedAt) return { ok: false, error: "棋谱确认门未通过。" };
  if (plies.length !== moveRows.length || plies.some((p, i) => p.ply_index !== i)) return { ok: false, error: "引擎结果与棋谱长度不一致。" };
  const curve = plies.map((ply) => evaluationScore(ply.eval_cp, ply.mate));
  const playerSide = PLAYER_NAME_PATTERN.test(game.whiteName) ? "w" as const : PLAYER_NAME_PATTERN.test(game.blackName) ? "b" as const : null;
  const initialFen = new Chess().fen();
  const records = moveRows.map((move, index) => {
    const ply = plies[index]!;
    const beforeFen = index === 0 ? initialFen : moveRows[index - 1]!.fenAfter;
    const before = evaluationScore(ply.eval_before_cp, ply.mate_before);
    const after = evaluationScore(ply.eval_cp, ply.mate);
    const moverSign = move.color === "w" ? 1 : -1;
    const bestLine = ply.best_line?.length ? ply.best_line : uciLineToSan(beforeFen, [ply.best_uci]);
    const betterMove = bestLine[0] ?? "";
    const actualIsBest = Boolean(betterMove) && normalizeSan(betterMove) === normalizeSan(move.adopted);
    const lossCp = actualIsBest ? 0 : Math.max(0, Math.round((before - after) * moverSign));
    const mateSwing = Math.abs(before) > 90_000 || Math.abs(after) > 90_000;
    return {
      ply_index: index,
      move_label: `${move.moveNumber}${move.color === "w" ? "." : "..."}${move.adopted}`,
      move_number: move.moveNumber,
      color: move.color,
      actual_move: move.adopted,
      better_move: betterMove,
      best_line: bestLine,
      before_fen: beforeFen,
      loss_cp: lossCp,
      loss_pawns: Math.min(99, Number((lossCp / 100).toFixed(1))),
      severity: severityForLoss(lossCp, mateSwing),
      actual_is_best: actualIsBest,
    };
  });
  const targetRows = playerSide ? records.filter((row) => row.color === playerSide) : records;
  const mistakes = targetRows
    .filter((row) => row.better_move && !row.actual_is_best && row.loss_cp >= 35)
    .sort((a, b) => b.loss_cp - a.loss_cp || a.ply_index - b.ply_index)
    .slice(0, 4);
  const positives = targetRows
    .filter((row) => row.actual_is_best || row.loss_cp <= 12)
    .sort((a, b) => Number(b.actual_is_best) - Number(a.actual_is_best) || b.ply_index - a.ply_index)
    .slice(0, 2);
  const target = playerSide === "w" ? `The tracked player (${PLAYER_NAME}) is White (${game.whiteName}).` : playerSide === "b" ? `The tracked player (${PLAYER_NAME}) is Black (${game.blackName}).` : "The tracked player is not in this game; review both sides neutrally.";
  const resultRule = game.result === "*" ? "The record is unfinished. Do not claim a winner or loser." : `Recorded result: ${game.result}.`;
  const coachingShape = z.object({
    ply_index: z.number().int().nonnegative(), explanation_zh: z.string().min(8).max(260), habit_zh: z.string().min(6).max(160),
    explanation_en: z.string().min(8).max(380), habit_en: z.string().min(6).max(220),
    // Defaults keep a writeup valid even if the model omits the depth fields.
    threat_zh: z.string().max(200).default(""), threat_en: z.string().max(280).default(""),
    motif_zh: z.string().max(40).default(""), motif_en: z.string().max(60).default(""),
  });
  const positiveShape = z.object({ ply_index: z.number().int().nonnegative(), detail_zh: z.string().min(8).max(220), detail_en: z.string().min(8).max(320) });
  const writeupSchema = z.object({
    summary_zh: z.string().min(30).max(600), summary_en: z.string().min(30).max(900),
    coaching: z.array(coachingShape).max(4), positives: z.array(positiveShape).max(2),
  });
  const writeup = await ctx.inference.complete(
    `Write a concise bilingual chess review using only the supplied Stockfish 17.1 depth ${depth} evidence. ${target} ${resultRule}\n\nThe main goal is to help ${PLAYER_NAME} learn from missed chances and mistakes, especially in a draw or loss. For each coaching item, explain why the supplied better_move and best_line improve on actual_move, name what the opponent is threatening in that position (threat_zh/threat_en: what happens if ${PLAYER_NAME} does nothing, and what remains after the better move), name the tactical motif in a few words (motif_zh/motif_en, e.g. fork, pin, back rank, hanging piece, missed checkmate, endgame technique), then give one concrete thinking habit a child can use next time. Never introduce a move, variation, score, result, or tactic that is not in the supplied records. Do not translate or rewrite chess notation. Do not call best_uci from a post-move position a recommendation: every better_move below was calculated from the position before the actual move. Keep the tone direct, specific, and encouraging rather than vague or blaming. Return one coaching entry for every supplied mistake record, using its exact ply_index. Positive notes may only use supplied positive records. If there are no mistake records, say the engine found no clear evaluation drop above 0.35 pawns rather than inventing one.\n\nGame: ${game.whiteName} vs ${game.blackName}\nMistake records: ${JSON.stringify(mistakes)}\nPositive records: ${JSON.stringify(positives)}`,
    { schema: writeupSchema, timeout_secs: 75 },
  );
  const coachingByPly = new Map(writeup.coaching.map((item) => [item.ply_index, item]));
  const improvements: z.infer<typeof insightShape>[] = mistakes.map((row) => {
    const note = coachingByPly.get(row.ply_index);
    return {
      ply_index: row.ply_index,
      title_zh: `第 ${row.move_number} 回合：错过 ${row.better_move}`,
      title_en: `Move ${row.move_number}: missed ${row.better_move}`,
      detail_zh: `${note?.explanation_zh ?? "这一步让局面评价明显下降。"} 练习重点：${note?.habit_zh ?? "落子前先比较将军、吃子和直接威胁。"}`,
      detail_en: `${note?.explanation_en ?? "This move caused a clear evaluation drop."} Practice: ${note?.habit_en ?? "Before moving, compare checks, captures, and direct threats."}`,
      actual_move: row.actual_move,
      better_move: row.better_move,
      best_line: row.best_line,
      loss_pawns: row.loss_pawns,
      severity: row.severity,
      threat_zh: note?.threat_zh || undefined,
      threat_en: note?.threat_en || undefined,
      motif_zh: note?.motif_zh || undefined,
      motif_en: note?.motif_en || undefined,
    };
  });
  const positiveByPly = new Map(writeup.positives.map((item) => [item.ply_index, item]));
  const highlights: z.infer<typeof insightShape>[] = positives.map((row) => {
    const note = positiveByPly.get(row.ply_index);
    return {
      ply_index: row.ply_index,
      title_zh: `第 ${row.move_number} 回合：${row.actual_move}`,
      title_en: `Move ${row.move_number}: ${row.actual_move}`,
      detail_zh: note?.detail_zh ?? "这一步与引擎首选一致，或几乎没有损失局面评价。",
      detail_en: note?.detail_en ?? "This matched the engine's first choice or kept nearly all of the position's value.",
      actual_move: row.actual_move,
    };
  });
  await db.delete(schema.analyses).where(eq(schema.analyses.gameId, gameId));
  await db.insert(schema.analyses).values({ gameId, engine: "Stockfish 17.1 Lite", depth, curveJson: JSON.stringify(curve), pliesJson: JSON.stringify(plies), summaryZh: writeup.summary_zh, summaryEn: writeup.summary_en, highlightsJson: JSON.stringify(highlights), improvementsJson: JSON.stringify(improvements) });
  await db.update(schema.games).set({ status: "analyzed", analysisProgress: 100, analysisError: "", analysisMessage: "分析完成", analysisStartedAt: null, analysisHeartbeatAt: new Date(), analysisPartialJson: "[]", analysisCompletedUnseen: true, analysisRetryCount: 0, analysisNextRetryAt: null, analysisFailureKind: "", analysisRunToken: null, analysisTaskId: null, updatedAt: new Date() }).where(eq(schema.games.id, gameId));
  ctx.invalidateQueries();
  return { ok: true };
}

type EnginePlyInput = {
  ply_index: number;
  eval_cp: number | null;
  mate: number | null;
  best_uci: string;
  eval_before_cp?: number | null;
  mate_before?: number | null;
  best_line?: string[];
};

export const Actions = {
  getWorkspace: defineAction({
    description: "Load the workspace: the selected or most recent game, the latest upload session, recent games, and groups. Also heals stuck uploads and interrupted analyses.",
    request: z.object({ game_id: z.number().int().positive().optional() }),
    response: z.object({ game: gameShape.nullable(), upload: uploadShape.nullable(), recent: z.array(recentGameShape), groups: z.array(groupShape), player_name: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // A read also acts as the durable watchdog. If a worker disappeared,
      // the server claims a single retry lease and resumes from the saved ply.
      await recoverInterruptedAnalysisJobs(ctx);
      // If every page of an upload finished OCR but the finalize call never
      // arrived, assemble the game from the cached transcripts now so the
      // review page opens instead of spinning forever.
      await finalizeTranscribedSessions(ctx);
      const rows = await db.select().from(schema.games).where(ne(schema.games.status, "failed"));
      const recentRows = rows.sort((a, b) => {
        if (a.eventDate && b.eventDate) return b.eventDate.localeCompare(a.eventDate) || b.updatedAt.getTime() - a.updatedAt.getTime();
        if (a.eventDate) return -1;
        if (b.eventDate) return 1;
        return b.updatedAt.getTime() - a.updatedAt.getTime();
      }).slice(0, 100);
      const game = args.game_id ? (await db.select().from(schema.games).where(and(eq(schema.games.id, args.game_id), ne(schema.games.status, "failed"))).limit(1))[0] : recentRows[0];
      const upload = (await db.select().from(schema.uploadSessions).orderBy(desc(schema.uploadSessions.updatedAt)).limit(1))[0];
      const recent = await Promise.all(recentRows.map(async (g) => {
        const images = await db.select({ id: schema.scoresheetImages.id }).from(schema.scoresheetImages).where(eq(schema.scoresheetImages.gameId, g.id));
        const white = g.whiteName.trim() || "待确认白方";
        const black = g.blackName.trim() || "待确认黑方";
        return { id: g.id, label: `${white} vs ${black}`, status: g.status, image_count: images.length, competition_date: g.eventDate, group_id: g.groupId };
      }));
      const groupRows = await db.select().from(schema.gameGroups).orderBy(desc(schema.gameGroups.updatedAt));
      const groups = groupRows.map((group) => ({ id: group.id, name: group.name, game_count: recentRows.filter((gameRow) => gameRow.groupId === group.id).length }));
      return {
        game: game ? await serializeGame(ctx, game) : null,
        upload: upload && (upload.status === "uploading" || upload.status === "processing" || Date.now() - upload.updatedAt.getTime() < OCR_CONFIG.uploadVisibilityMs) ? { id: upload.id, status: upload.status as "uploading" | "processing" | "complete" | "failed", uploaded_count: upload.uploadedCount, expected_images: upload.expectedImages, game_id: upload.gameId, error: upload.error, updated_at: upload.updatedAt.toISOString() } : null,
        recent,
        groups,
        player_name: PLAYER_NAME,
      };
    },
  }),

  getEventPage: defineAction({
    description: "Load all games played on one competition date for the combined event page.",
    request: z.object({ event_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), expected_count: z.number().int().min(1).max(20).default(3) }),
    response: eventPageResponse,
    async handler(ctx, args): Promise<z.infer<typeof eventPageResponse>> {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.games).where(and(eq(schema.games.eventDate, args.event_date), ne(schema.games.status, "failed"))).orderBy(asc(schema.games.createdAt));
      const games = await Promise.all(rows.map(async (row) => {
        const serialized = await serializeGame(ctx, row);
        return {
          id: serialized.id,
          white_name: serialized.white_name,
          black_name: serialized.black_name,
          event_date: serialized.event_date,
          result: serialized.result,
          status: serialized.status,
          moves: serialized.moves.map((move) => ({ move_number: move.move_number, color: move.color, san: move.adopted })),
          analysis: serialized.analysis,
        };
      }));
      return { event_date: args.event_date, expected_count: args.expected_count, complete: games.length === args.expected_count, games };
    },
  }),

  createUploadSession: defineAction({
    description: "Create or resume a resumable scoresheet upload session and report which pages already have cached OCR transcripts.",
    request: z.object({ session_id: z.string().uuid(), white_name: z.string().trim().max(80).default(""), black_name: z.string().trim().max(80).default(""), event_date: z.string().max(10).default(""), result: resultSchema.default("*"), expected_images: z.number().int().min(1).max(OCR_CONFIG.maxPages) }),
    response: z.object({ ok: z.boolean(), session_id: z.string(), uploaded_indices: z.array(z.number()), error: z.string().optional() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const existing = (await db.select().from(schema.uploadSessions).where(eq(schema.uploadSessions.id, args.session_id)).limit(1))[0];
      if (!existing) {
        await db.insert(schema.uploadSessions).values({ id: args.session_id, whiteName: args.white_name, blackName: args.black_name, eventDate: args.event_date, result: args.result, expectedImages: args.expected_images, status: "uploading" });
      } else if (existing.status !== "complete"
        && (existing.whiteName !== args.white_name || existing.blackName !== args.black_name
          || existing.eventDate !== args.event_date || existing.result !== args.result
          || existing.expectedImages !== args.expected_images)) {
        // A user can correct the optional date/result before resuming the same
        // interrupted upload. Keep that latest form state with the session.
        // The client also polls this action while a page is being recognized;
        // an unchanged poll must not refresh updatedAt, or a vanished client
        // would keep its zombie session "alive" past the stale sweep.
        await db.update(schema.uploadSessions).set({ whiteName: args.white_name, blackName: args.black_name, eventDate: args.event_date, result: args.result, expectedImages: args.expected_images, updatedAt: new Date() }).where(eq(schema.uploadSessions.id, args.session_id));
      }
      const images = await db.select().from(schema.uploadImages).where(eq(schema.uploadImages.sessionId, args.session_id)).orderBy(asc(schema.uploadImages.imageIndex));
      // Only report pages whose OCR result is durably cached. If a prior
      // attempt saved the photo but stopped during recognition, the client
      // resends that one page and resumes instead of skipping it forever.
      return { ok: true, session_id: args.session_id, uploaded_indices: images.filter((image) => Boolean(image.transcriptJson)).map((image) => image.imageIndex) };
    },
  }),

  uploadScoresheetImage: defineAction({
    description: "Save one scoresheet photo into an upload session (fast; recognition runs later in the background). Re-sending a page replaces its saved photo unless it already has a cached transcript.",
    request: z.object({ session_id: z.string().uuid(), image_index: z.number().int().min(0).max(OCR_CONFIG.maxPages - 1), image: imageInputSchema }),
    response: z.object({ ok: z.boolean(), uploaded_count: z.number(), recognized_count: z.number().optional(), in_progress: z.boolean().optional(), error: z.string().optional() }),
    async handler(ctx, args) {
      // OCR is a paid operation: only the owner may start it from a browser.
      // Agent and scheduled calls act for the owner and arrive viewerless.
      if (ctx.viewer && ctx.viewer.isOwner !== true) return { ok: false, uploaded_count: 0, error: "只有所有者可以上传并识别记分纸。" };
      const db = ctx.db<typeof schema>();
      const session = (await db.select().from(schema.uploadSessions).where(eq(schema.uploadSessions.id, args.session_id)).limit(1))[0];
      if (!session) return { ok: false, uploaded_count: 0, error: "上传任务不存在，请重新开始。" };
      const pageWhere = and(eq(schema.uploadImages.sessionId, args.session_id), eq(schema.uploadImages.imageIndex, args.image_index));
      const existing = (await db.select().from(schema.uploadImages).where(pageWhere).limit(1))[0];
      const counts = async () => {
        const rows = await db.select().from(schema.uploadImages).where(eq(schema.uploadImages.sessionId, args.session_id));
        return { saved: rows.length, recognized: rows.filter((image) => Boolean(image.transcriptJson)).length };
      };
      if (existing?.transcriptJson) {
        const { saved, recognized } = await counts();
        return { ok: true, uploaded_count: saved, recognized_count: recognized };
      }
      // Save only — no OCR in this request. The photo bytes are kept
      // transiently (image_base64) so the background worker, and any retry,
      // never need the client to resend the photo.
      if (!existing) {
        const key = `uploads/${args.session_id}/scoresheet-${args.image_index + 1}.jpg`;
        await ctx.blobs.put(key, base64ToBytes(args.image.data_base64), { contentType: args.image.mime_type });
        await db.insert(schema.uploadImages).values({ sessionId: args.session_id, imageIndex: args.image_index, blobKey: key, mimeType: args.image.mime_type, width: args.image.width, height: args.image.height, filename: args.image.filename, transcriptJson: "", imageBase64: args.image.data_base64 });
      } else {
        await ctx.blobs.put(existing.blobKey, base64ToBytes(args.image.data_base64), { contentType: args.image.mime_type });
        await db.update(schema.uploadImages).set({ mimeType: args.image.mime_type, width: args.image.width, height: args.image.height, filename: args.image.filename, imageBase64: args.image.data_base64, ocrStartedAt: null }).where(pageWhere);
      }
      const { saved, recognized } = await counts();
      await db.update(schema.uploadSessions).set({ status: "uploading", uploadedCount: recognized, error: "", updatedAt: new Date() }).where(eq(schema.uploadSessions.id, args.session_id));
      ctx.invalidateQueries();
      return { ok: true, uploaded_count: saved, recognized_count: recognized };
    },
  }),

  finalizeUploadSession: defineAction({
    description: "Start background OCR for a fully uploaded session and return immediately; the game appears in review when recognition finishes. Assembles synchronously only when every transcript is already cached.",
    request: z.object({ session_id: z.string().uuid() }),
    response: z.object({ ok: z.boolean(), status: z.string(), error: z.string().optional() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const session = (await db.select().from(schema.uploadSessions).where(eq(schema.uploadSessions.id, args.session_id)).limit(1))[0];
      if (!session) return { ok: false, status: "failed", error: "找不到上传任务，请重新开始。" };
      if (session.status === "complete" || session.gameId) return { ok: true, status: "complete" };
      const images = await db.select().from(schema.uploadImages).where(eq(schema.uploadImages.sessionId, args.session_id));
      if (images.length !== session.expectedImages) return { ok: false, status: "uploading", error: `还差 ${session.expectedImages - images.length} 张照片没有上传。点击重试继续。` };
      if (images.every((image) => Boolean(image.transcriptJson))) {
        const processed = await processUploadedSession(ctx, args.session_id);
        return processed.ok ? { ok: true, status: "complete" } : { ok: false, status: "failed", error: processed.error };
      }
      // A live worker is already on it; don't spawn a duplicate.
      if (session.status === "processing" && session.taskId && Date.now() - session.updatedAt.getTime() < OCR_WORKER_STALE_MS) {
        return { ok: true, status: "processing" };
      }
      await spawnOcrWorker(ctx, args.session_id);
      return { ok: true, status: "processing" };
    },
  }),

  retryUploadSession: defineAction({
    description: "Resume an interrupted upload: requeue background OCR from the saved photos (no reselect needed), assemble from cached transcripts, or report that photos are still missing.",
    request: z.object({ session_id: z.string().uuid() }),
    response: z.object({ ok: z.boolean(), status: z.string(), error: z.string().optional() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const session = (await db.select().from(schema.uploadSessions).where(eq(schema.uploadSessions.id, args.session_id)).limit(1))[0];
      if (!session) return { ok: false, status: "failed", error: "这次上传已失效，请重新选择照片。" };
      if (session.status === "complete" || session.gameId) return { ok: true, status: "complete" };
      const images = await db.select().from(schema.uploadImages).where(eq(schema.uploadImages.sessionId, args.session_id));
      if (images.length < session.expectedImages) {
        await db.update(schema.uploadSessions).set({ status: "uploading", error: "", uploadedCount: images.filter((image) => Boolean(image.transcriptJson)).length, updatedAt: new Date() }).where(eq(schema.uploadSessions.id, args.session_id));
        return { ok: true, status: "uploading" };
      }
      if (images.every((image) => Boolean(image.transcriptJson))) {
        const processed = await processUploadedSession(ctx, args.session_id);
        return processed.ok ? { ok: true, status: "complete" } : { ok: false, status: "failed", error: processed.error };
      }
      await spawnOcrWorker(ctx, args.session_id);
      return { ok: true, status: "processing" };
    },
  }),

  processOcrSession: defineAction({
    description: "Background worker entry: OCR every pending page of an upload session from its saved photos, then assemble the game into review. Called by the spawned task with its run token.",
    request: z.object({ session_id: z.string().uuid(), run_token: z.string().uuid() }),
    response: z.object({ ok: z.boolean(), game_id: z.number().optional(), error: z.string().optional() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const session = (await db.select().from(schema.uploadSessions).where(eq(schema.uploadSessions.id, args.session_id)).limit(1))[0];
      if (!session) return { ok: false, error: "上传任务不存在。" };
      if (session.gameId) return { ok: true, game_id: session.gameId };
      if (session.taskId && session.taskId !== args.run_token) return { ok: false, error: "这次后台识别已被更新的任务替代。" };
      const result = await runOcrSession(ctx, args.session_id);
      return result.ok ? { ok: true, game_id: result.game_id } : { ok: false, error: result.error };
    },
  }),

  recoverStuckUploads: defineAction({
    description: "Assemble every upload session whose pages all finished OCR but was never finalized, pushing those games into review.",
    request: z.object({}),
    response: z.object({ ok: z.boolean(), finalized: z.number(), game_ids: z.array(z.number()) }),
    async handler(ctx) {
      const result = await finalizeTranscribedSessions(ctx);
      return { ok: true, finalized: result.finalized, game_ids: result.game_ids };
    },
  }),

  processUploadSession: defineAction({
    description: "Assemble one upload session's cached page transcripts into a game in review.",
    request: z.object({ session_id: z.string().uuid() }),
    response: z.object({ ok: z.boolean(), game_id: z.number().optional(), error: z.string().optional() }),
    async handler(ctx, args) {
      return await processUploadedSession(ctx, args.session_id);
    },
  }),

  scanScoresheets: defineAction({
    description: "Legacy one-shot path: store scoresheet photos and OCR them into a game in review in a single call.",
    request: z.object({ white_name: z.string().trim().max(80).default(""), black_name: z.string().trim().max(80).default(""), event_date: z.string().max(10).default(""), result: resultSchema.default("*"), images: z.array(imageInputSchema).min(1).max(OCR_CONFIG.maxPages) }),
    response: z.object({ ok: z.boolean(), game_id: z.number().optional(), error: z.string().optional() }),
    async handler(ctx, args) {
      if (ctx.viewer && ctx.viewer.isOwner !== true) return { ok: false, error: "只有所有者可以识别记分纸。" };
      const db = ctx.db<typeof schema>();
      const inserted = await db.insert(schema.games).values({ whiteName: args.white_name, blackName: args.black_name, namesConfirmed: Boolean(args.white_name && args.black_name), eventDate: args.event_date, result: args.result, status: "scanning" }).returning({ id: schema.games.id });
      const gameId = inserted[0]?.id;
      if (!gameId) return { ok: false, error: "无法建立这盘棋，请重试。" };
      try {
        const storedImages: Array<z.infer<typeof imageInputSchema> & { id: number }> = [];
        for (let i = 0; i < args.images.length; i++) {
          const image = args.images[i];
          if (!image) continue;
          const ext = image.mime_type === "image/png" ? "png" : "jpg";
          const key = `games/${gameId}/scoresheet-${i + 1}.${ext}`;
          await ctx.blobs.put(key, base64ToBytes(image.data_base64), { contentType: image.mime_type });
          const rows = await db.insert(schema.scoresheetImages).values({ gameId, blobKey: key, mimeType: image.mime_type, width: image.width, height: image.height, sortOrder: i }).returning({ id: schema.scoresheetImages.id });
          storedImages.push({ id: rows[0]!.id, ...image });
        }
        const largest = storedImages.reduce((a, b) => (a.width * a.height >= b.width * b.height ? a : b), storedImages[0]!);
        const transcript = await ctx.inference.complete(
          `${ocrPrompt(0)} Transcribe in reading order across all attached pages; page_index is zero-based in attachment order.`,
          { schema: ocrSchema, images: storedImages.map((image, i) => ({ dataBase64: image.data_base64, mimeType: image.mime_type, filename: image.filename, caption: `Scoresheet page ${i + 1}` })), timeout_secs: ocrTimeoutSecs(largest.width, largest.height) },
        );
        const suppliedWhite = args.white_name.trim();
        const suppliedBlack = args.black_name.trim();
        await db.update(schema.games).set({
          whiteName: suppliedWhite || recognizedName(transcript.headers.white_name, transcript.headers.white_confidence),
          blackName: suppliedBlack || recognizedName(transcript.headers.black_name, transcript.headers.black_confidence),
          whiteNameConfidence: suppliedWhite ? null : transcript.headers.white_confidence,
          blackNameConfidence: suppliedBlack ? null : transcript.headers.black_confidence,
          namesConfirmed: Boolean(suppliedWhite && suppliedBlack),
          eventDate: args.event_date || recognizedCompetitionDate(transcript.headers.event_date, transcript.headers.event_date_confidence),
        }).where(eq(schema.games.id, gameId));
        const byNumber = new Map<number, (typeof transcript.rows)[number]>();
        for (const row of transcript.rows.sort((a, b) => a.page_index - b.page_index || a.move_number - b.move_number)) {
          const prior = byNumber.get(row.move_number);
          if (!prior || row.white_confidence + row.black_confidence > prior.white_confidence + prior.black_confidence) byNumber.set(row.move_number, row);
        }
        const rawRows: Array<{ raw: string; alts: string[]; confidence: number; page: number; y: number; moveNumber: number; color: "w" | "b" }> = [];
        for (const row of [...byNumber.values()].sort((a, b) => a.move_number - b.move_number)) {
          if (row.white_raw.trim()) rawRows.push({ raw: row.white_raw.trim(), alts: (row.white_alts ?? []).map((alt) => alt.trim()).filter(Boolean), confidence: row.white_confidence, page: row.page_index, y: row.row_y, moveNumber: row.move_number, color: "w" });
          if (row.black_raw.trim()) rawRows.push({ raw: row.black_raw.trim(), alts: (row.black_alts ?? []).map((alt) => alt.trim()).filter(Boolean), confidence: row.black_confidence, page: row.page_index, y: row.row_y, moveNumber: row.move_number, color: "b" });
        }
        const rebuilt = rebuild(rawRows);
        if (rawRows.length) {
          await db.insert(schema.moves).values(rawRows.map((row, i) => {
            const built = rebuilt[i]!;
            return { gameId, plyIndex: i, moveNumber: row.moveNumber, color: row.color, raw: row.raw, adopted: built.adopted, confidence: built.confidence, reviewStatus: built.reviewStatus, sourceImageId: storedImages[Math.min(row.page, storedImages.length - 1)]?.id ?? null, sourceY: row.y, candidatesJson: JSON.stringify(built.candidates), fenAfter: built.fenAfter, uci: built.uci, userConfirmed: built.userConfirmed, altsJson: JSON.stringify(row.alts), chainBreak: built.chainBreak };
          }));
        }
        const chainBreaks = rebuilt.filter((built) => built.chainBreak).length;
        const scanWarning = !rawRows.length
          ? "这盘棋暂时没有读出任何走法，照片已保存；可以在校对页手动添加走法，或删掉后换更清楚的照片重拍。"
          : chainBreaks ? `有 ${chainBreaks} 处走法链断裂（疑似漏记、记错或将死后多记），已标黄待确认；从断裂处往后的走法已继续组装。` : "";
        await db.update(schema.games).set({ status: "review", currentPly: 0, scanWarning, updatedAt: new Date() }).where(eq(schema.games.id, gameId));
        ctx.invalidateQueries();
        return { ok: true, game_id: gameId };
      } catch {
        // Degrade, never fail: an unreadable scoresheet still becomes an
        // editable game with its photos attached and a warning.
        await db.update(schema.games).set({ status: "review", scanWarning: "照片没有读出走法，已先生成可编辑棋谱；请对照原图手动补录，或删掉后换更清楚的照片重拍。", updatedAt: new Date() }).where(eq(schema.games.id, gameId));
        ctx.invalidateQueries();
        return { ok: true, game_id: gameId };
      }
    },
  }),

  createGameGroup: defineAction({
    description: "Create a named group for collecting games from one event, returning the existing group when the name already exists.",
    request: z.object({ name: z.string().trim().min(1).max(60) }),
    response: z.object({ ok: z.boolean(), group_id: z.number().optional(), error: z.string().optional() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const groups = await db.select().from(schema.gameGroups);
      const existing = groups.find((group) => group.name.trim().toLocaleLowerCase() === args.name.trim().toLocaleLowerCase());
      if (existing) return { ok: true, group_id: existing.id };
      const inserted = await db.insert(schema.gameGroups).values({ name: args.name.trim(), updatedAt: new Date() }).returning({ id: schema.gameGroups.id });
      ctx.invalidateQueries();
      return { ok: true, group_id: inserted[0]?.id };
    },
  }),

  assignGameGroup: defineAction({
    description: "Move a game into a group, or clear its group when group_id is null.",
    request: z.object({ game_id: z.number().int().positive(), group_id: z.number().int().positive().nullable() }),
    response: z.object({ ok: z.boolean(), error: z.string().optional() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const game = (await db.select().from(schema.games).where(eq(schema.games.id, args.game_id)).limit(1))[0];
      if (!game) return { ok: false, error: "找不到这盘棋。" };
      if (args.group_id !== null) {
        const group = (await db.select().from(schema.gameGroups).where(eq(schema.gameGroups.id, args.group_id)).limit(1))[0];
        if (!group) return { ok: false, error: "找不到这个分组。" };
        await db.update(schema.gameGroups).set({ updatedAt: new Date() }).where(eq(schema.gameGroups.id, args.group_id));
      }
      await db.update(schema.games).set({ groupId: args.group_id, updatedAt: new Date() }).where(eq(schema.games.id, args.game_id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteGame: defineAction({
    description: "Permanently delete a game together with its moves, analysis, upload session, and original scoresheet photos.",
    request: z.object({ game_id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean(), error: z.string().optional() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const game = (await db.select().from(schema.games).where(eq(schema.games.id, args.game_id)).limit(1))[0];
      if (!game) return { ok: true };
      const images = await db.select().from(schema.scoresheetImages).where(eq(schema.scoresheetImages.gameId, args.game_id));
      const sessions = await db.select().from(schema.uploadSessions).where(eq(schema.uploadSessions.gameId, args.game_id));
      const uploadRows = (await Promise.all(sessions.map((session) => db.select().from(schema.uploadImages).where(eq(schema.uploadImages.sessionId, session.id))))).flat();
      const blobKeys = [...new Set([...images.map((image) => image.blobKey), ...uploadRows.map((image) => image.blobKey)])];
      try {
        for (const key of blobKeys) await ctx.blobs.delete(key);
      } catch {
        return { ok: false, error: "原始照片暂时没有删除成功，请稍后再试。" };
      }
      for (const session of sessions) await db.delete(schema.uploadSessions).where(eq(schema.uploadSessions.id, session.id));
      await db.delete(schema.games).where(eq(schema.games.id, args.game_id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  updateGameMeta: defineAction({
    description: "Save the reviewed player names, competition date, and result for a game, confirming the names.",
    request: z.object({
      game_id: z.number().int().positive(),
      white_name: z.string().trim().min(1).max(80),
      black_name: z.string().trim().min(1).max(80),
      event_date: z.string().refine((value) => {
        if (value === "") return true;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
        const [year, month, day] = value.split("-").map(Number);
        const parsed = new Date(Date.UTC(year!, month! - 1, day));
        return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month! - 1 && parsed.getUTCDate() === day;
      }, "日期格式不正确。"),
      result: resultSchema,
      white_rating: z.number().int().min(0).max(4000).nullable().optional(),
      black_rating: z.number().int().min(0).max(4000).nullable().optional(),
      event_name: z.string().trim().max(120).optional(),
      round_label: z.string().trim().max(40).optional(),
      board_label: z.string().trim().max(40).optional(),
      confirm_names: z.boolean().default(true),
    }),
    response: z.object({ ok: z.boolean(), error: z.string().optional() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const game = (await db.select().from(schema.games).where(eq(schema.games.id, args.game_id)).limit(1))[0];
      if (!game) return { ok: false, error: "找不到这盘棋。" };
      await db.update(schema.games).set({
        whiteName: args.white_name, blackName: args.black_name, eventDate: args.event_date, result: args.result, namesConfirmed: args.confirm_names,
        // Omitted metadata keeps its stored value; an explicit null/empty clears it.
        whiteRating: args.white_rating === undefined ? game.whiteRating : args.white_rating,
        blackRating: args.black_rating === undefined ? game.blackRating : args.black_rating,
        eventName: args.event_name === undefined ? game.eventName : args.event_name,
        roundLabel: args.round_label === undefined ? game.roundLabel : args.round_label,
        boardLabel: args.board_label === undefined ? game.boardLabel : args.board_label,
        updatedAt: new Date(),
      }).where(eq(schema.games.id, args.game_id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  chooseMove: defineAction({
    description: "Adopt a corrected move at one ply during review and rebuild every later position from it.",
    request: z.object({ game_id: z.number().int().positive(), ply_index: z.number().int().nonnegative(), adopted: z.string().trim().min(1).max(20), force_raw: z.boolean().default(false) }),
    response: z.object({ ok: z.boolean(), error: z.string().optional() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.moves).where(eq(schema.moves.gameId, args.game_id)).orderBy(asc(schema.moves.plyIndex));
      if (!rows.length || !rows[args.ply_index]) return { ok: false, error: "找不到这一步。" };
      // Tolerant replay: a chain-break ply earlier in the game must not
      // block editing later plies. Replay adopted moves where legal, flip
      // the side to move where a pass was recorded, and skip frozen rows;
      // the beam rebuild after the edit re-derives every position anyway.
      let position = new Chess();
      for (let i = 0; i < args.ply_index; i++) {
        const earlier = rows[i];
        if (!earlier) continue;
        try { position.move(earlier.adopted); continue; } catch { /* try pass / skip below */ }
        const flipped = flipTurnFen(position.fen());
        if (flipped) {
          try { const next = new Chess(flipped); next.move(earlier.adopted); position = next; continue; } catch { /* frozen row: keep position */ }
        }
      }
      const selectedMove = position.moves({ verbose: true }).find((move) => normalizeSan(move.san) === normalizeSan(args.adopted));
      if (!selectedMove && !args.force_raw) return { ok: false, error: `“${args.adopted}”在当前局面不是合法走法。请选择列表中的走法，或检查 SAN 写法。` };
      const adopted = selectedMove?.san ?? args.adopted;
      const rebuilt = rebuild(rows.map((m, i) => ({ raw: m.raw, alts: safeJson<string[]>(m.altsJson, []), adopted: i === args.ply_index ? adopted : m.adopted, confidence: m.confidence, userConfirmed: i === args.ply_index ? true : m.userConfirmed, forceRaw: i === args.ply_index && args.force_raw })));
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i], built = rebuilt[i];
        if (!row || !built) continue;
        await db.update(schema.moves).set({ adopted: built.adopted, confidence: built.confidence, reviewStatus: built.reviewStatus, candidatesJson: JSON.stringify(built.candidates), fenAfter: built.fenAfter, uci: built.uci, userConfirmed: built.userConfirmed, chainBreak: built.chainBreak }).where(eq(schema.moves.id, row.id));
      }
      await db.update(schema.games).set({ currentPly: args.ply_index, confirmedAt: null, confirmedBy: null, status: "review", updatedAt: new Date() }).where(eq(schema.games.id, args.game_id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  truncateMoves: defineAction({
    description: "Delete a move and every move after it (a misread tail after the game already ended), returning the game to review so it can be re-confirmed.",
    request: z.object({ game_id: z.number().int().positive(), from_ply_index: z.number().int().nonnegative() }),
    response: z.object({ ok: z.boolean(), deleted_count: z.number().optional(), remaining_count: z.number().optional(), error: z.string().optional() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const game = (await db.select().from(schema.games).where(eq(schema.games.id, args.game_id)).limit(1))[0];
      if (!game) return { ok: false, error: "找不到这盘棋。" };
      if (game.status === "analyzing") return { ok: false, error: "这盘棋正在分析，暂时不能删除走法。等分析结束或中断后再试。" };
      const rows = await db.select().from(schema.moves).where(eq(schema.moves.gameId, args.game_id)).orderBy(asc(schema.moves.plyIndex));
      if (!rows.length) return { ok: false, error: "这盘棋还没有走法。" };
      if (args.from_ply_index < 1) return { ok: false, error: "至少要保留第一手；要删整盘棋请用记录页的删除。" };
      if (args.from_ply_index >= rows.length) return { ok: false, error: "所选位置已经是棋局末尾，没有可删除的走法。" };
      const deletedCount = rows.length - args.from_ply_index;
      await db.delete(schema.moves).where(and(eq(schema.moves.gameId, args.game_id), gt(schema.moves.plyIndex, args.from_ply_index - 1)));
      // The stored analysis was computed over the deleted tail; drop it and
      // reopen review exactly like a move correction does.
      await db.delete(schema.analyses).where(eq(schema.analyses.gameId, args.game_id));
      await db.update(schema.games).set({
        status: "review", confirmedAt: null, confirmedBy: null,
        currentPly: Math.min(game.currentPly, args.from_ply_index - 1),
        analysisProgress: 0, analysisError: "", analysisMessage: "", analysisPartialJson: "[]",
        analysisStartedAt: null, analysisHeartbeatAt: null, analysisTaskId: null,
        analysisCompletedUnseen: false, analysisRetryCount: 0, analysisNextRetryAt: null,
        analysisFailureKind: "", analysisRunToken: null,
        updatedAt: new Date(),
      }).where(eq(schema.games.id, args.game_id));
      ctx.invalidateQueries();
      return { ok: true, deleted_count: deletedCount, remaining_count: args.from_ply_index };
    },
  }),

  appendManualMove: defineAction({
    description: "Append one manually entered SAN move at the end of a game after validating it against the current last position; the game returns to review and any old analysis is discarded.",
    request: z.object({ game_id: z.number().int().positive(), san: z.string().trim().min(1).max(20) }),
    response: z.object({ ok: z.boolean(), ply_index: z.number().optional(), adopted: z.string().optional(), error: z.string().optional() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const game = (await db.select().from(schema.games).where(eq(schema.games.id, args.game_id)).limit(1))[0];
      if (!game) return { ok: false, error: "找不到这盘棋。" };
      if (game.status === "analyzing") return { ok: false, error: "这盘棋正在分析，暂时不能添加走法。等分析结束或中断后再试。" };
      const rows = await db.select().from(schema.moves).where(eq(schema.moves.gameId, args.game_id)).orderBy(asc(schema.moves.plyIndex));
      const last = rows.at(-1);
      let position: Chess;
      try {
        position = new Chess(last ? last.fenAfter : undefined);
      } catch {
        return { ok: false, error: "最后一手的局面数据无效，无法接着加。请先修正最后一手。" };
      }
      const expectedTurn = rows.length % 2 === 0 ? "w" as const : "b" as const;
      if (position.turn() !== expectedTurn) return { ok: false, error: `最后一手的局面轮次对不上：棋谱下一手应是${expectedTurn === "w" ? "白方" : "黑方"}，但局面里轮到${position.turn() === "w" ? "白方" : "黑方"}。请先逐手修正前面的红色走法，让局面重新算出来，再手动添加。` };
      if (position.isCheckmate()) return { ok: false, error: "当前局面已经将死，没有合法走法可以再加。如果记分纸上还有后续走法，请先逐手修正前面的红色走法，让局面重新算出来。" };
      if (position.isDraw() || position.isStalemate()) return { ok: false, error: "当前局面已经和棋/逼和，没有合法走法可以再加。如果记分纸上还有后续走法，请先逐手修正前面的红色走法。" };
      const legal = position.moves({ verbose: true });
      const matches = legal.filter((move) => normalizeSan(move.san) === normalizeSan(args.san));
      const chosen = matches[0];
      if (!chosen) {
        // Underspecified SAN (e.g. "Rd1" when two rooks reach d1) matches no
        // canonical SAN; name the ambiguity instead of a flat "illegal".
        const destination = normalizeSan(args.san).match(/([a-h][1-8])(?:=[QRBN])?$/)?.[1];
        const pieceLetter = normalizeSan(args.san).match(/^[KQRBN]/)?.[0];
        const pieceByLetter: Record<string, string> = { K: "k", Q: "q", R: "r", B: "b", N: "n" };
        const sameDestination = destination ? legal.filter((move) => move.to === destination && (!pieceLetter || move.piece === pieceByLetter[pieceLetter])) : [];
        if (sameDestination.length > 1) {
          return { ok: false, error: `“${args.san}”有歧义：${sameDestination.map((move) => move.san).join("、")} 都能走到 ${destination}。请写全消歧记谱，例如 ${sameDestination[0]!.san}。` };
        }
        const side = position.turn() === "w" ? "白方" : "黑方";
        return { ok: false, error: `“${args.san}”在当前局面不是合法走法（当前轮到${side}走棋）。请检查记谱写法（如 Qb4、exd5、O-O），或先修正更早的走法。` };
      }
      if (matches.length > 1) return { ok: false, error: `“${args.san}”有歧义，请写全消歧记谱，例如 ${matches.map((move) => move.san).join(" 或 ")}。` };
      const nextPly = rows.length;
      const color = nextPly % 2 === 0 ? "w" as const : "b" as const;
      const moveNumber = Math.floor(nextPly / 2) + 1;
      position.move(chosen.san);
      await db.insert(schema.moves).values({
        gameId: args.game_id,
        plyIndex: nextPly,
        moveNumber,
        color,
        raw: args.san.trim(),
        adopted: chosen.san,
        confidence: 1,
        reviewStatus: "green",
        sourceImageId: null,
        sourceY: 0,
        candidatesJson: "[]",
        fenAfter: position.fen(),
        uci: `${chosen.from}${chosen.to}${chosen.promotion ?? ""}`,
        userConfirmed: true,
        isManual: true,
      });
      // An appended move changes the game exactly like a correction does:
      // reopen review and drop the analysis computed over the shorter game.
      await db.delete(schema.analyses).where(eq(schema.analyses.gameId, args.game_id));
      await db.update(schema.games).set({
        status: "review", confirmedAt: null, confirmedBy: null,
        currentPly: nextPly,
        analysisProgress: 0, analysisError: "", analysisMessage: "", analysisPartialJson: "[]",
        analysisStartedAt: null, analysisHeartbeatAt: null, analysisTaskId: null,
        analysisCompletedUnseen: false, analysisRetryCount: 0, analysisNextRetryAt: null,
        analysisFailureKind: "", analysisRunToken: null,
        updatedAt: new Date(),
      }).where(eq(schema.games.id, args.game_id));
      ctx.invalidateQueries();
      return { ok: true, ply_index: nextPly, adopted: chosen.san };
    },
  }),

  importConfirmedGame: defineAction({
    description: "Record an owner-supplied, already-confirmed game (player names, competition date, result, and SAN move list) directly in confirmed status without scoresheet OCR, optionally filing it into a named event group created on demand. Idempotent: the same players, date, and move sequence return the existing game instead of duplicating it.",
    request: z.object({
      white_name: z.string().trim().min(1).max(80),
      black_name: z.string().trim().min(1).max(80),
      event_date: z.string().refine((value) => {
        if (value === "") return true;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
        const [year, month, day] = value.split("-").map(Number);
        const parsed = new Date(Date.UTC(year!, month! - 1, day));
        return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month! - 1 && parsed.getUTCDate() === day;
      }, "日期格式不正确。").default(""),
      result: resultSchema.default("*"),
      white_rating: z.number().int().min(0).max(4000).nullable().default(null),
      black_rating: z.number().int().min(0).max(4000).nullable().default(null),
      event_name: z.string().trim().max(120).default(""),
      round_label: z.string().trim().max(40).default(""),
      board_label: z.string().trim().max(40).default(""),
      group_name: z.string().trim().max(60).default(""),
      moves: z.array(z.string().trim().min(1).max(20)).min(1).max(400),
      confirmed_by: z.string().trim().min(1).max(60).default(OWNER_NAME),
    }),
    response: z.object({ ok: z.boolean(), game_id: z.number().optional(), group_id: z.number().nullable().optional(), created: z.boolean().optional(), total_moves: z.number().optional(), error: z.string().optional() }),
    async handler(ctx, args) {
      // Recording a game writes to the owner's archive; shared viewers may
      // browse but not add records. Agent and post-submit calls arrive
      // viewerless and act for the owner.
      if (ctx.viewer && ctx.viewer.isOwner !== true) return { ok: false, error: "只有所有者可以记录棋谱。" };
      const db = ctx.db<typeof schema>();
      // Every supplied move must be legal in sequence; nothing is stored
      // unless the whole game replays cleanly.
      const position = new Chess();
      const canonical: string[] = [];
      for (let i = 0; i < args.moves.length; i++) {
        const san = args.moves[i]!;
        const legal = position.moves({ verbose: true }).find((move) => normalizeSan(move.san) === normalizeSan(san));
        if (!legal) return { ok: false, error: `第 ${Math.floor(i / 2) + 1} 手${i % 2 === 0 ? "白方" : "黑方"}的 “${san}” 在当前局面不是合法走法，整盘没有存入。` };
        position.move(legal.san);
        canonical.push(legal.san);
      }
      let groupId: number | null = null;
      if (args.group_name) {
        const groups = await db.select().from(schema.gameGroups);
        const existingGroup = groups.find((group) => group.name.trim().toLocaleLowerCase() === args.group_name.toLocaleLowerCase());
        if (existingGroup) {
          groupId = existingGroup.id;
        } else {
          const insertedGroup = await db.insert(schema.gameGroups).values({ name: args.group_name, updatedAt: new Date() }).returning({ id: schema.gameGroups.id });
          groupId = insertedGroup[0]?.id ?? null;
        }
      }
      // Idempotency: an identical record (same players, date, and move
      // sequence) is returned as-is; only a missing group assignment is
      // filled in, so a re-run never duplicates or overwrites user edits.
      const sameDay = await db.select().from(schema.games).where(eq(schema.games.eventDate, args.event_date));
      for (const candidate of sameDay) {
        if (candidate.whiteName.trim().toLocaleLowerCase() !== args.white_name.toLocaleLowerCase()) continue;
        if (candidate.blackName.trim().toLocaleLowerCase() !== args.black_name.toLocaleLowerCase()) continue;
        const rows = await db.select().from(schema.moves).where(eq(schema.moves.gameId, candidate.id)).orderBy(asc(schema.moves.plyIndex));
        if (rows.length !== canonical.length) continue;
        if (!rows.every((row, i) => normalizeSan(row.adopted) === normalizeSan(canonical[i]!))) continue;
        const fill = {
          ...(groupId !== null && candidate.groupId === null ? { groupId } : {}),
          ...(candidate.whiteRating === null && args.white_rating !== null ? { whiteRating: args.white_rating } : {}),
          ...(candidate.blackRating === null && args.black_rating !== null ? { blackRating: args.black_rating } : {}),
          ...(!candidate.eventName && args.event_name ? { eventName: args.event_name } : {}),
          ...(!candidate.roundLabel && args.round_label ? { roundLabel: args.round_label } : {}),
          ...(!candidate.boardLabel && args.board_label ? { boardLabel: args.board_label } : {}),
        };
        if (Object.keys(fill).length) {
          await db.update(schema.games).set({ ...fill, updatedAt: new Date() }).where(eq(schema.games.id, candidate.id));
          if (groupId !== null && candidate.groupId === null) await db.update(schema.gameGroups).set({ updatedAt: new Date() }).where(eq(schema.gameGroups.id, groupId));
          ctx.invalidateQueries();
        }
        return { ok: true, game_id: candidate.id, group_id: candidate.groupId ?? groupId, created: false, total_moves: rows.length };
      }
      const now = new Date();
      const inserted = await db.insert(schema.games).values({
        groupId,
        whiteName: args.white_name,
        blackName: args.black_name,
        namesConfirmed: true,
        whiteRating: args.white_rating,
        blackRating: args.black_rating,
        eventName: args.event_name,
        roundLabel: args.round_label,
        boardLabel: args.board_label,
        eventDate: args.event_date,
        result: args.result,
        status: "confirmed",
        confirmedBy: args.confirmed_by,
        confirmedAt: now,
        currentPly: canonical.length - 1,
        updatedAt: now,
      }).returning({ id: schema.games.id });
      const gameId = inserted[0]?.id;
      if (!gameId) return { ok: false, error: "棋谱没有存入，请重试。" };
      const rebuilt = rebuild(canonical.map((raw) => ({ raw, confidence: 1, userConfirmed: true })));
      await db.insert(schema.moves).values(canonical.map((san, i) => {
        const built = rebuilt[i]!;
        return {
          gameId,
          plyIndex: i,
          moveNumber: Math.floor(i / 2) + 1,
          color: i % 2 === 0 ? "w" : "b",
          raw: san,
          adopted: built.adopted,
          confidence: built.confidence,
          reviewStatus: built.reviewStatus,
          sourceImageId: null,
          sourceY: 0,
          candidatesJson: JSON.stringify(built.candidates),
          fenAfter: built.fenAfter,
          uci: built.uci,
          userConfirmed: true,
          // Owner-supplied notation, not OCR: the review drawer then says
          // the move was entered manually instead of hunting for a photo.
          isManual: true,
        };
      }));
      if (groupId !== null) await db.update(schema.gameGroups).set({ updatedAt: now }).where(eq(schema.gameGroups.id, groupId));
      ctx.invalidateQueries();
      return { ok: true, game_id: gameId, group_id: groupId, created: true, total_moves: canonical.length };
    },
  }),

  setCurrentPly: defineAction({
    description: "Remember which ply the board is currently showing for a game.",
    request: z.object({ game_id: z.number().int().positive(), ply_index: z.number().int().nonnegative() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // Browsing through a game is view state, not a game edit. Updating
      // updatedAt here made undated records jump to the top of the archive.
      await db.update(schema.games).set({ currentPly: args.ply_index }).where(eq(schema.games.id, args.game_id));
      return { ok: true };
    },
  }),

  confirmGame: defineAction({
    description: "Confirm a reviewed scoresheet so it becomes eligible for Stockfish analysis and export.",
    request: z.object({ game_id: z.number().int().positive(), confirmed_by: z.string().trim().min(1).max(60).default(OWNER_NAME) }),
    response: z.object({ ok: z.boolean(), error: z.string().optional() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const game = (await db.select().from(schema.games).where(eq(schema.games.id, args.game_id)).limit(1))[0];
      if (!game?.namesConfirmed || !game.whiteName.trim() || !game.blackName.trim()) return { ok: false, error: "请先确认白方和黑方姓名。" };
      const rows = await db.select().from(schema.moves).where(eq(schema.moves.gameId, args.game_id)).orderBy(asc(schema.moves.plyIndex));
      if (!rows.length) return { ok: false, error: "还没有可确认的走法。" };
      const unresolved = rows.filter((m) => !m.uci || (m.reviewStatus === "red" && !m.userConfirmed));
      if (unresolved.length) return { ok: false, error: `还有 ${unresolved.length} 个红色走法需要确认。` };
      const now = new Date();
      const result = inferredTerminalResult(rows) ?? game.result;
      await db.update(schema.games).set({ status: "confirmed", result, confirmedBy: args.confirmed_by, confirmedAt: now, updatedAt: now, analysisError: "" }).where(eq(schema.games.id, args.game_id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  startAnalysis: defineAction({
    description: "Queue background Stockfish analysis for a confirmed game, resuming from any saved checkpoint.",
    request: z.object({ game_id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean(), error: z.string().optional() }),
    async handler(ctx, args) {
      if (ctx.viewer && ctx.viewer.isOwner !== true) return { ok: false, error: "只有所有者可以启动分析。" };
      const db = ctx.db<typeof schema>();
      const game = (await db.select().from(schema.games).where(eq(schema.games.id, args.game_id)).limit(1))[0];
      if (!game?.confirmedAt) return { ok: false, error: "必须先确认棋谱，才能开始分析。" };
      const now = new Date();
      const active = await db.select().from(schema.games).where(eq(schema.games.status, "analyzing"));
      const freshActive = active.filter((row) => row.id !== args.game_id && row.analysisHeartbeatAt && now.getTime() - row.analysisHeartbeatAt.getTime() <= ANALYSIS_STALE_MS);
      if (freshActive.length >= 2) return { ok: false, error: "已有两盘棋正在分析，请等一盘完成后再开始。" };
      const currentFresh = game.status === "analyzing" && game.analysisHeartbeatAt && now.getTime() - game.analysisHeartbeatAt.getTime() <= ANALYSIS_STALE_MS;
      if (currentFresh) return { ok: true };
      const rows = await db.select().from(schema.moves).where(eq(schema.moves.gameId, args.game_id)).orderBy(asc(schema.moves.plyIndex));
      if (!rows.length || rows.some((row) => !row.uci)) return { ok: false, error: "棋谱里还有不能推演的走法，请先回到校对页处理。" };
      try { rows.forEach((row) => new Chess(row.fenAfter)); }
      catch { return { ok: false, error: "棋谱局面数据损坏，请返回校对页重新确认。" }; }
      const saved = safeJson<EnginePlyInput[]>(game.analysisPartialJson, []);
      const validSaved = saved.length <= rows.length && saved.every((ply, index) => ply.ply_index === index && ply.eval_before_cp !== undefined && ply.mate_before !== undefined && Array.isArray(ply.best_line));
      const resumable = game.status !== "analyzed" && validSaved ? saved : [];
      const progress = resumable.length ? Math.min(92, Math.round((resumable.length / rows.length) * 92)) : 0;
      const runToken = crypto.randomUUID();
      await db.update(schema.games).set({
        status: "analyzing",
        analysisProgress: progress,
        analysisError: "",
        analysisMessage: resumable.length ? `从已保存的 ${resumable.length}/${rows.length} 步继续` : "已进入后台队列",
        analysisStartedAt: now,
        analysisHeartbeatAt: now,
        analysisPartialJson: JSON.stringify(resumable),
        analysisCompletedUnseen: false,
        analysisRetryCount: 0,
        analysisNextRetryAt: null,
        analysisFailureKind: "",
        analysisRunToken: runToken,
        updatedAt: now,
      }).where(eq(schema.games.id, args.game_id));
      const task = await spawnAnalysisWorker(ctx, args.game_id, resumable.length, runToken, 0);
      if (!task.ok) {
        const retryNumber = 1;
        await db.update(schema.games).set({
          analysisRunToken: null,
          analysisHeartbeatAt: null,
          analysisRetryCount: retryNumber,
          analysisFailureKind: "transient",
          analysisNextRetryAt: new Date(Date.now() + retryDelayMs(retryNumber)),
          analysisMessage: `后台中断，正在自动重试（第 ${retryNumber} 次）`,
          updatedAt: new Date(),
        }).where(eq(schema.games.id, args.game_id));
        ctx.invalidateQueries();
        return { ok: true };
      }
      await db.update(schema.games).set({ analysisTaskId: task.taskId, updatedAt: new Date() }).where(eq(schema.games.id, args.game_id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  processAnalysisJob: defineAction({
    description: "Run one Stockfish analysis job batch for a game; called by the spawned background worker with its run token.",
    request: z.object({ game_id: z.number().int().positive(), run_token: z.string().uuid() }),
    response: z.object({ ok: z.boolean(), done: z.boolean(), progress: z.number(), error: z.string().optional() }),
    privileged: [privileged.analyzePositions],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let game = (await db.select().from(schema.games).where(eq(schema.games.id, args.game_id)).limit(1))[0];
      if (!game || game.status !== "analyzing") return { ok: false, done: false, progress: game?.analysisProgress ?? 0, error: "这盘棋当前没有分析任务。" };
      if (game.analysisRunToken !== args.run_token) return { ok: false, done: false, progress: game.analysisProgress, error: "这次后台任务已被更新的重试替代。" };

      const moves = await db.select().from(schema.moves).where(eq(schema.moves.gameId, args.game_id)).orderBy(asc(schema.moves.plyIndex));
      let partial = safeJson<EnginePlyInput[]>(game.analysisPartialJson, []);
      if (!moves.length || moves.some((move) => !move.uci)) {
        const error = await markAnalysisFailed(ctx, args.game_id, { kind: "deterministic", userMessage: "棋谱里还有不能推演的走法，请返回校对页处理。" }, game.analysisRetryCount);
        return { ok: false, done: false, progress: game.analysisProgress, error };
      }
      try { moves.forEach((move) => new Chess(move.fenAfter)); }
      catch {
        const error = await markAnalysisFailed(ctx, args.game_id, { kind: "deterministic", userMessage: "棋谱局面数据损坏，请返回校对页重新确认。" }, game.analysisRetryCount);
        return { ok: false, done: false, progress: game.analysisProgress, error };
      }
      const validPartial = partial.length <= moves.length && partial.every((ply, index) => ply.ply_index === index && ply.eval_before_cp !== undefined && ply.mate_before !== undefined && Array.isArray(ply.best_line));
      if (!validPartial) {
        const error = await markAnalysisFailed(ctx, args.game_id, { kind: "deterministic", userMessage: "已保存的分析断点与棋谱不一致，请手动重新开始分析。" }, game.analysisRetryCount);
        return { ok: false, done: false, progress: game.analysisProgress, error };
      }

      let retryCount = game.analysisRetryCount;
      const retryTransient = async (failure: AnalysisFailure) => {
        if (failure.kind !== "transient") return { retry: false, message: await markAnalysisFailed(ctx, args.game_id, failure, retryCount) };
        if (retryCount >= ANALYSIS_MAX_AUTOMATIC_RETRIES) return { retry: false, message: await markAnalysisFailed(ctx, args.game_id, failure, retryCount) };
        retryCount += 1;
        const delay = retryDelayMs(retryCount);
        await db.update(schema.games).set({
          analysisRetryCount: retryCount,
          analysisFailureKind: "transient",
          analysisNextRetryAt: new Date(Date.now() + delay),
          analysisMessage: `后台中断，正在自动重试（第 ${retryCount} 次）`,
          analysisError: "",
          analysisHeartbeatAt: new Date(),
          updatedAt: new Date(),
        }).where(eq(schema.games.id, args.game_id));
        ctx.invalidateQueries();
        await new Promise((resolve) => setTimeout(resolve, delay));
        const lease = (await db.select().from(schema.games).where(eq(schema.games.id, args.game_id)).limit(1))[0];
        if (!lease || lease.status !== "analyzing" || lease.analysisRunToken !== args.run_token) return { retry: false, message: "这次后台任务已被更新的重试替代。" };
        await db.update(schema.games).set({ analysisNextRetryAt: null, analysisHeartbeatAt: new Date(), updatedAt: new Date() }).where(eq(schema.games.id, args.game_id));
        return { retry: true, message: "" };
      };

      while (partial.length < moves.length) {
        const start = partial.length;
        const batch = moves.slice(start, start + ANALYSIS_BATCH_SIZE);
        type EngineBatch = { plies: Array<{ eval_cp: number | null; mate: number | null; best_uci: string; pv_uci: string[] }> };
        let afterEngine: EngineBatch | null = null;
        let beforeEngine: EngineBatch | null = null;
        while (!afterEngine || !beforeEngine) {
          await db.update(schema.games).set({
            analysisMessage: `正在分析第 ${start + 1}–${Math.min(start + batch.length, moves.length)} 步`,
            analysisHeartbeatAt: new Date(),
            analysisNextRetryAt: null,
            updatedAt: new Date(),
          }).where(eq(schema.games.id, args.game_id));
          try {
            const beforeFens = batch.map((_, index) => {
              const absoluteIndex = start + index;
              return absoluteIndex === 0 ? new Chess().fen() : moves[absoluteIndex - 1]!.fenAfter;
            });
            [afterEngine, beforeEngine] = await Promise.all([
              ctx.executePrivileged(privileged.analyzePositions, { fens: batch.map((move) => move.fenAfter), depth: 12 }),
              ctx.executePrivileged(privileged.analyzePositions, { fens: beforeFens, depth: 12 }),
            ]);
            if (afterEngine!.plies.length !== batch.length || beforeEngine!.plies.length !== batch.length) throw new Error("engine result length mismatch");
          } catch (error) {
            afterEngine = null;
            beforeEngine = null;
            const failure = classifyAnalysisFailure(error);
            const decision = await retryTransient(failure);
            if (!decision.retry) return { ok: false, done: false, progress: Math.min(92, Math.round((partial.length / moves.length) * 92)), error: decision.message };
          }
        }
        partial = [...partial, ...afterEngine!.plies.map((after, index) => {
          const before = beforeEngine!.plies[index]!;
          const absoluteIndex = start + index;
          const beforeFen = absoluteIndex === 0 ? new Chess().fen() : moves[absoluteIndex - 1]!.fenAfter;
          return {
            ply_index: absoluteIndex,
            eval_cp: after.eval_cp,
            mate: after.mate,
            best_uci: before.best_uci,
            eval_before_cp: before.eval_cp,
            mate_before: before.mate,
            best_line: uciLineToSan(beforeFen, before.pv_uci, 4),
          };
        })];
        const progress = Math.min(92, Math.round((partial.length / moves.length) * 92));
        await db.update(schema.games).set({
          analysisPartialJson: JSON.stringify(partial),
          analysisProgress: progress,
          analysisMessage: partial.length < moves.length ? `已完成 ${partial.length}/${moves.length} 步` : "正在生成复盘总结",
          analysisHeartbeatAt: new Date(),
          analysisNextRetryAt: null,
          updatedAt: new Date(),
        }).where(eq(schema.games.id, args.game_id));
        ctx.invalidateQueries();
      }

      while (true) {
        try {
          await completeAnalysis(ctx, args.game_id, 12, partial);
          return { ok: true, done: true, progress: 100 };
        } catch (error) {
          const failure = classifyAnalysisFailure(error);
          const decision = await retryTransient(failure);
          if (!decision.retry) return { ok: false, done: false, progress: 92, error: decision.message };
          await db.update(schema.games).set({ analysisMessage: "正在重新生成复盘总结", analysisHeartbeatAt: new Date(), updatedAt: new Date() }).where(eq(schema.games.id, args.game_id));
        }
      }
    },
  }),

  recoverInterruptedAnalyses: defineAction({
    description: "Watchdog pass that schedules or resumes Stockfish analyses whose background worker disappeared.",
    request: z.object({}),
    response: z.object({ ok: z.boolean(), queued: z.number(), waiting: z.number(), failed: z.number() }),
    async handler(ctx) {
      const result = await recoverInterruptedAnalysisJobs(ctx, true);
      return { ok: true, ...result };
    },
  }),

  acknowledgeAnalysis: defineAction({
    description: "Mark a completed analysis as seen so its completion banner stops showing.",
    request: z.object({ game_id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.update(schema.games).set({ analysisCompletedUnseen: false }).where(eq(schema.games.id, args.game_id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  cleanupQaUpload: defineAction({
    description: "Delete a QA test upload session; refuses any session that is not dated 2099-12-31.",
    request: z.object({ session_id: z.string().uuid() }),
    response: z.object({ ok: z.boolean(), error: z.string().optional() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const session = (await db.select().from(schema.uploadSessions).where(eq(schema.uploadSessions.id, args.session_id)).limit(1))[0];
      if (!session) return { ok: true };
      // QA imports use an impossible future date so this maintenance action
      // can never remove an ordinary user-created record.
      if (session.eventDate !== "2099-12-31") return { ok: false, error: "这不是测试导入，不能清理。" };
      // Session first: it references the game, so deleting the game while
      // the session row exists violates the foreign key.
      const gameId = session.gameId;
      await db.delete(schema.uploadSessions).where(eq(schema.uploadSessions.id, args.session_id));
      if (gameId) await db.delete(schema.games).where(eq(schema.games.id, gameId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  exportArchive: defineAction({
    description: "Export every game, group, move, analysis, and source photo reference as one backup manifest.",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      error: z.string().optional(),
      filename: z.string().optional(),
      manifest_text: z.string().optional(),
      images: z.array(z.object({ url: z.string(), filename: z.string() })),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const [gameRows, groupRows, moveRows, imageRows, analysisRows] = await Promise.all([
        db.select().from(schema.games).orderBy(asc(schema.games.createdAt)),
        db.select().from(schema.gameGroups).orderBy(asc(schema.gameGroups.createdAt)),
        db.select().from(schema.moves).orderBy(asc(schema.moves.gameId), asc(schema.moves.plyIndex)),
        db.select().from(schema.scoresheetImages).orderBy(asc(schema.scoresheetImages.gameId), asc(schema.scoresheetImages.sortOrder)),
        db.select().from(schema.analyses).orderBy(asc(schema.analyses.gameId), asc(schema.analyses.createdAt)),
      ]);
      if (!gameRows.length) return { ok: false, error: "还没有棋谱可以备份。", images: [] };

      const imageFiles = await Promise.all(imageRows.map(async (image) => {
        const extension = image.mimeType === "image/png" ? "png" : "jpg";
        return {
          gameId: image.gameId,
          imageId: image.id,
          sortOrder: image.sortOrder,
          width: image.width,
          height: image.height,
          filename: `photos/game-${image.gameId}/scoresheet-${image.sortOrder + 1}.${extension}`,
          url: await ctx.blobs.getUrl(image.blobKey, { expiresInSeconds: 900 }),
        };
      }));
      const groupsById = new Map(groupRows.map((group) => [group.id, group.name]));
      const archive = {
        version: 1,
        exported_at: new Date().toISOString(),
        game_count: gameRows.length,
        photo_count: imageRows.length,
        groups: groupRows.map((group) => ({ id: group.id, name: group.name, created_at: group.createdAt.toISOString(), updated_at: group.updatedAt.toISOString() })),
        games: gameRows.map((game) => ({
          id: game.id,
          group: game.groupId ? { id: game.groupId, name: groupsById.get(game.groupId) ?? "" } : null,
          white: game.whiteName,
          black: game.blackName,
          white_rating: game.whiteRating,
          black_rating: game.blackRating,
          event_name: game.eventName,
          round_label: game.roundLabel,
          board_label: game.boardLabel,
          event_date: game.eventDate,
          result: game.result,
          status: game.status,
          confirmed_by: game.confirmedBy,
          confirmed_at: iso(game.confirmedAt),
          created_at: game.createdAt.toISOString(),
          updated_at: game.updatedAt.toISOString(),
          photos: imageFiles.filter((image) => image.gameId === game.id).map(({ imageId, sortOrder, width, height, filename }) => ({ id: imageId, order: sortOrder, width, height, file: filename })),
          moves: moveRows.filter((move) => move.gameId === game.id).map((move) => ({
            ply_index: move.plyIndex,
            move_number: move.moveNumber,
            color: move.color,
            raw: move.raw,
            adopted: move.adopted,
            confidence: move.confidence,
            review_status: move.reviewStatus,
            source_photo_id: move.sourceImageId,
            source_y: move.sourceY,
            fen_after: move.fenAfter,
            uci: move.uci,
            user_confirmed: move.userConfirmed,
          })),
          analyses: analysisRows.filter((analysis) => analysis.gameId === game.id).map((analysis) => ({
            engine: analysis.engine,
            depth: analysis.depth,
            curve: safeJson(analysis.curveJson, []),
            plies: safeJson(analysis.pliesJson, []),
            summary_zh: analysis.summaryZh,
            summary_en: analysis.summaryEn,
            highlights: safeJson(analysis.highlightsJson, []),
            improvements: safeJson(analysis.improvementsJson, []),
            created_at: analysis.createdAt.toISOString(),
          })),
        })),
      };
      return {
        ok: true,
        filename: `${PLAYER_NAME.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "player"}-chess-backup-${new Date().toISOString().slice(0, 10)}.zip`,
        manifest_text: JSON.stringify(archive, null, 2),
        images: imageFiles.map(({ url, filename }) => ({ url, filename })),
      };
    },
  }),

  exportGame: defineAction({
    description: "Export one confirmed game as PGN and JSON text with a download filename.",
    request: z.object({ game_id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean(), error: z.string().optional(), json_text: z.string().optional(), pgn: z.string().optional(), filename: z.string().optional() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const game = (await db.select().from(schema.games).where(eq(schema.games.id, args.game_id)).limit(1))[0];
      if (!game?.confirmedAt) return { ok: false, error: "确认棋谱后才能导出。" };
      const rows = await db.select().from(schema.moves).where(eq(schema.moves.gameId, args.game_id)).orderBy(asc(schema.moves.plyIndex));
      const chess = new Chess();
      for (const row of rows) chess.move(row.adopted);
      const result = inferredTerminalResult(rows) ?? game.result;
      chess.header("Event", game.eventName || "?", "Site", "?", "Date", game.eventDate ? game.eventDate.replace(/-/g, ".") : "????.??.??", "Round", game.roundLabel || "?", "White", game.whiteName, "Black", game.blackName, "Result", result,
        ...(game.whiteRating !== null ? ["WhiteElo", String(game.whiteRating)] : []),
        ...(game.blackRating !== null ? ["BlackElo", String(game.blackRating)] : []),
        ...(game.boardLabel ? ["Board", game.boardLabel] : []));
      const slug = `${game.whiteName}-vs-${game.blackName}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `game-${game.id}`;
      const payload = { v: 1, meta: { white: game.whiteName, black: game.blackName, white_rating: game.whiteRating, black_rating: game.blackRating, event_name: game.eventName, round_label: game.roundLabel, board_label: game.boardLabel, result, date: game.eventDate, slug }, confirmed: { by: game.confirmedBy, at: game.confirmedAt.toISOString() }, moves: rows.map((m) => ({ n: m.moveNumber, color: m.color, raw: m.raw, adopted: m.adopted, fen_after: m.fenAfter })) };
      return { ok: true, json_text: JSON.stringify(payload, null, 2), pgn: chess.pgn(), filename: slug };
    },
  }),
} satisfies ActionsModule;
