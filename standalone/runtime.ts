// Standalone runtime adapter: everything the Muse space runtime provides
// through ctx, implemented with local resources so the exact same
// server/src/actions.ts runs outside Muse.
//
//   ctx.db                 -> local SQLite file (Drizzle, bun:sqlite),
//                             migrations from drizzle/ applied on startup
//   ctx.blobs              -> files under <dataDir>/blobs, served at /blobs/
//   ctx.inference.complete -> operator's own OpenAI/Anthropic/Gemini key
//                             (standalone/inference.ts)
//   ctx.agent.spawnTask    -> in-process background dispatch of the named
//                             action, deduped by dedupeKey; the persisted
//                             run tokens and workspace watchdog in
//                             actions.ts keep their meaning
//   ctx.executePrivileged  -> in-process call into server/src/privileged.ts,
//                             which loads the Stockfish WASM engine from
//                             the public `stockfish` npm package (there is
//                             no native binary to spawn and no platform
//                             privileged executor to go through)
//   ctx.viewer             -> the local operator is the owner
//   ctx.invalidateQueries  -> no-op; the client polls while jobs run
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { Actions } from "../server/src/actions";
import { privilegedHandlers } from "../server/src/privileged";
import { aiConfigFromEnv, inferenceComplete, type AiConfig } from "./inference";

export type StandaloneConfig = {
  rootDir: string;
  dataDir: string;
  host: string;
  port: number;
  ai: AiConfig;
};

export function configFromEnv(rootDir: string): StandaloneConfig {
  return {
    rootDir,
    dataDir: resolve(process.env.DATA_DIR?.trim() || join(rootDir, "data")),
    host: process.env.HOST?.trim() || "127.0.0.1",
    port: Number(process.env.PORT?.trim() || 3000),
    ai: aiConfigFromEnv(),
  };
}

function applyMigrations(sqlite: Database, rootDir: string) {
  sqlite.exec("CREATE TABLE IF NOT EXISTS __standalone_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
  const applied = new Set(
    (sqlite.query("SELECT name FROM __standalone_migrations").all() as Array<{ name: string }>).map((row) => row.name),
  );
  const dir = join(rootDir, "drizzle");
  const files = readdirSync(dir).filter((name) => name.endsWith(".sql")).sort();
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(join(dir, file), "utf8");
    const statements = sql.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean);
    sqlite.transaction(() => {
      for (const statement of statements) sqlite.exec(statement);
      sqlite.query("INSERT INTO __standalone_migrations (name, applied_at) VALUES (?, ?)").run(file, Date.now());
    })();
  }
}

export type Runtime = {
  config: StandaloneConfig;
  dispatch: (action: string, args: unknown) => Promise<unknown>;
  blobPath: (key: string) => string | null;
};

export function createRuntime(config: StandaloneConfig): Runtime {
  mkdirSync(join(config.dataDir, "blobs"), { recursive: true });
  const sqlite = new Database(join(config.dataDir, "app.db"), { create: true });
  sqlite.exec("PRAGMA journal_mode = WAL");
  sqlite.exec("PRAGMA foreign_keys = ON");
  applyMigrations(sqlite, config.rootDir);
  const db = drizzle(sqlite);

  const blobRoot = join(config.dataDir, "blobs");
  const blobPath = (key: string): string | null => {
    const path = resolve(blobRoot, key);
    return path === blobRoot || path.startsWith(blobRoot + sep) ? path : null;
  };

  const inFlight = new Map<string, Promise<unknown>>();

  const ctx = {
    db: () => db,
    blobs: {
      async put(key: string, bytes: Uint8Array) {
        const path = blobPath(key);
        if (!path) throw new Error(`invalid blob key: ${key}`);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, bytes);
      },
      async delete(key: string) {
        const path = blobPath(key);
        if (path && existsSync(path)) rmSync(path);
      },
      async getUrl(key: string) {
        return `/blobs/${key.split("/").map(encodeURIComponent).join("/")}`;
      },
    },
    inference: {
      complete: (prompt: string, options: never) => inferenceComplete(config.ai, prompt, options),
    },
    agent: {
      async spawnTask(prompt: string, options: { expectsAction: string; dedupeKey?: string }) {
        const args = backgroundArgs(options.expectsAction, prompt);
        if (!args) return { ok: false };
        const dedupeKey = options.dedupeKey ?? `${options.expectsAction}-${crypto.randomUUID()}`;
        if (!inFlight.has(dedupeKey)) {
          const job = new Promise((resolveJob) => setTimeout(resolveJob, 0))
            .then(() => dispatch(options.expectsAction, args))
            .catch((error) => {
              console.error(`background ${options.expectsAction} failed:`, error instanceof Error ? error.message : error);
            })
            .finally(() => inFlight.delete(dedupeKey));
          inFlight.set(dedupeKey, job);
        }
        return { ok: true, taskId: dedupeKey };
      },
    },
    async executePrivileged(descriptor: { name: string }, args: unknown) {
      const handler = (privilegedHandlers as Record<string, ((a: never) => Promise<unknown>) | undefined>)[descriptor.name];
      if (!handler) throw new Error(`unknown privileged handler: ${descriptor.name}`);
      return handler(args as never);
    },
    invalidateQueries() {
      // The standalone client polls the workspace while an upload or
      // analysis is active, which is also what drives the watchdog.
    },
    viewer: { isOwner: true },
  };

  async function dispatch(action: string, args: unknown): Promise<unknown> {
    const definition = (Actions as Record<string, {
      request: { parse: (value: unknown) => unknown };
      response: { parse: (value: unknown) => unknown };
      handler: (ctx: unknown, args: unknown) => Promise<unknown>;
    } | undefined>)[action];
    if (!definition) throw new Error(`unknown action: ${action}`);
    const parsedArgs = definition.request.parse(args ?? {});
    const result = await definition.handler(ctx, parsedArgs);
    return definition.response.parse(result);
  }

  return { config, dispatch, blobPath };
}

// spawnTask prompts are written for an agent ("Call processOcrSession
// exactly once with session_id ... and run_token ..."). In-process, the
// adapter extracts the same arguments deterministically instead.
function backgroundArgs(action: string, prompt: string): Record<string, unknown> | null {
  const uuid = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
  if (action === "processOcrSession") {
    const session = prompt.match(new RegExp(`session_id "(${uuid})"`))?.[1];
    const token = prompt.match(new RegExp(`run_token "(${uuid})"`))?.[1];
    return session && token ? { session_id: session, run_token: token } : null;
  }
  if (action === "processAnalysisJob") {
    const game = prompt.match(/game_id (\d+)/)?.[1];
    const token = prompt.match(new RegExp(`run_token "(${uuid})"`))?.[1];
    return game && token ? { game_id: Number(game), run_token: token } : null;
  }
  return null;
}
