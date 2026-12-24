import { integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const gameGroups = sqliteTable("game_groups", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const games = sqliteTable("games", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  groupId: integer("group_id").references(() => gameGroups.id, { onDelete: "set null" }),
  whiteName: text("white_name").notNull().default(""),
  blackName: text("black_name").notNull().default(""),
  whiteNameConfidence: real("white_name_confidence"),
  blackNameConfidence: real("black_name_confidence"),
  namesConfirmed: integer("names_confirmed", { mode: "boolean" }).notNull().default(false),
  whiteRating: integer("white_rating"),
  blackRating: integer("black_rating"),
  eventName: text("event_name").notNull().default(""),
  roundLabel: text("round_label").notNull().default(""),
  boardLabel: text("board_label").notNull().default(""),
  eventDate: text("event_date").notNull().default(""),
  result: text("result").notNull().default("*"),
  status: text("status").notNull().default("draft"),
  confirmedBy: text("confirmed_by"),
  confirmedAt: integer("confirmed_at", { mode: "timestamp_ms" }),
  currentPly: integer("current_ply").notNull().default(0),
  analysisProgress: integer("analysis_progress").notNull().default(0),
  analysisError: text("analysis_error").notNull().default(""),
  analysisStartedAt: integer("analysis_started_at", { mode: "timestamp_ms" }),
  analysisTaskId: text("analysis_task_id"),
  analysisHeartbeatAt: integer("analysis_heartbeat_at", { mode: "timestamp_ms" }),
  analysisMessage: text("analysis_message").notNull().default(""),
  analysisPartialJson: text("analysis_partial_json").notNull().default("[]"),
  analysisCompletedUnseen: integer("analysis_completed_unseen", { mode: "boolean" }).notNull().default(false),
  analysisRetryCount: integer("analysis_retry_count").notNull().default(0),
  analysisNextRetryAt: integer("analysis_next_retry_at", { mode: "timestamp_ms" }),
  analysisFailureKind: text("analysis_failure_kind").notNull().default(""),
  analysisRunToken: text("analysis_run_token"),
  scanWarning: text("scan_warning").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const scoresheetImages = sqliteTable("scoresheet_images", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  gameId: integer("game_id").notNull().references(() => games.id, { onDelete: "cascade" }),
  blobKey: text("blob_key").notNull(),
  mimeType: text("mime_type").notNull(),
  width: integer("width").notNull(),
  height: integer("height").notNull(),
  sortOrder: integer("sort_order").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const moves = sqliteTable("moves", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  gameId: integer("game_id").notNull().references(() => games.id, { onDelete: "cascade" }),
  plyIndex: integer("ply_index").notNull(),
  moveNumber: integer("move_number").notNull(),
  color: text("color").notNull(),
  raw: text("raw").notNull(),
  adopted: text("adopted").notNull(),
  confidence: real("confidence").notNull(),
  reviewStatus: text("review_status").notNull(),
  sourceImageId: integer("source_image_id").references(() => scoresheetImages.id),
  sourceY: real("source_y").notNull().default(0.5),
  candidatesJson: text("candidates_json").notNull().default("[]"),
  fenAfter: text("fen_after").notNull(),
  uci: text("uci").notNull().default(""),
  userConfirmed: integer("user_confirmed", { mode: "boolean" }).notNull().default(false),
  isManual: integer("is_manual", { mode: "boolean" }).notNull().default(false),
  altsJson: text("alts_json").notNull().default("[]"),
  chainBreak: integer("chain_break", { mode: "boolean" }).notNull().default(false),
});

export const uploadSessions = sqliteTable("upload_sessions", {
  id: text("id").primaryKey(),
  whiteName: text("white_name").notNull().default("White"),
  blackName: text("black_name").notNull().default("Black"),
  eventDate: text("event_date").notNull().default(""),
  result: text("result").notNull().default("*"),
  expectedImages: integer("expected_images").notNull(),
  status: text("status").notNull().default("uploading"),
  uploadedCount: integer("uploaded_count").notNull().default(0),
  gameId: integer("game_id").references(() => games.id),
  taskId: text("task_id"),
  error: text("error").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const uploadImages = sqliteTable("upload_images", {
  sessionId: text("session_id").notNull().references(() => uploadSessions.id, { onDelete: "cascade" }),
  imageIndex: integer("image_index").notNull(),
  blobKey: text("blob_key").notNull(),
  mimeType: text("mime_type").notNull(),
  width: integer("width").notNull(),
  height: integer("height").notNull(),
  filename: text("filename").notNull(),
  transcriptJson: text("transcript_json").notNull().default(""),
  ocrStartedAt: integer("ocr_started_at", { mode: "timestamp_ms" }),
  // Transient copy of the prepared photo so background OCR (and retries)
  // never need the client to resend it; cleared once a transcript is cached.
  imageBase64: text("image_base64").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => ({
  uploadImagePk: primaryKey({ columns: [table.sessionId, table.imageIndex] }),
}));

export const analyses = sqliteTable("analyses", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  gameId: integer("game_id").notNull().references(() => games.id, { onDelete: "cascade" }),
  engine: text("engine").notNull(),
  depth: integer("depth").notNull(),
  curveJson: text("curve_json").notNull(),
  pliesJson: text("plies_json").notNull(),
  summaryZh: text("summary_zh").notNull(),
  summaryEn: text("summary_en").notNull(),
  highlightsJson: text("highlights_json").notNull(),
  improvementsJson: text("improvements_json").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});
