// Standalone HTTP server: serves the built client, the action endpoint
// the client already speaks (POST ./actions with {action, args}), and
// scoresheet photos from the local blob directory. No account, no
// platform: `bun run start` or `docker compose up` and open the URL.
import { existsSync, readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { ZodError } from "zod";
import { configFromEnv, createRuntime } from "./runtime";

// dist/server.js lives in standalone/dist, the source in standalone/;
// either way the repository root is where drizzle/ and data/ belong.
const here = import.meta.dir;
const rootDir = resolve(here.endsWith(join("standalone", "dist")) ? join(here, "..", "..") : join(here, ".."));
const config = configFromEnv(rootDir);
const runtime = createRuntime(config);
const clientDir = join(rootDir, "standalone", "dist", "client");

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".json": "application/json",
};

function staticFile(path: string, cache: string): Response | null {
  if (!existsSync(path)) return null;
  return new Response(readFileSync(path), {
    headers: {
      "content-type": CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream",
      "cache-control": cache,
    },
  });
}

const server = Bun.serve({
  hostname: config.host,
  port: config.port,
  // Scoresheet uploads carry base64 photos; the legacy one-shot action
  // can hold six of them.
  maxRequestBodySize: 64 * 1024 * 1024,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") {
      return Response.json({
        ok: true,
        player_name: process.env.PLAYER_NAME?.trim() || "Alex",
        ai_provider: config.ai.provider || "not configured",
        ai_model: config.ai.model || null,
      });
    }
    if (url.pathname === "/actions" && request.method === "POST") {
      let payload: { action?: unknown; args?: unknown };
      try {
        payload = await request.json() as { action?: unknown; args?: unknown };
      } catch {
        return Response.json({ error: "request body must be JSON" }, { status: 400 });
      }
      if (typeof payload.action !== "string") {
        return Response.json({ error: "missing action name" }, { status: 400 });
      }
      try {
        return Response.json(await runtime.dispatch(payload.action, payload.args ?? {}));
      } catch (error) {
        if (error instanceof ZodError) {
          const detail = error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
          return Response.json({ error: detail }, { status: 400 });
        }
        console.error(`action ${payload.action} failed:`, error);
        return Response.json(
          { error: error instanceof Error ? error.message : "request failed" },
          { status: 500 },
        );
      }
    }
    if (url.pathname.startsWith("/blobs/") && request.method === "GET") {
      const key = url.pathname.slice("/blobs/".length).split("/").map(decodeURIComponent).join("/");
      const path = runtime.blobPath(key);
      const file = path ? staticFile(path, "private, max-age=3600") : null;
      return file ?? new Response("not found", { status: 404 });
    }
    if (request.method === "GET") {
      const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      if (/^[\w.-]+$/.test(name)) {
        const file = staticFile(join(clientDir, name), name === "index.html" ? "no-cache" : "public, max-age=3600");
        if (file) return file;
      }
      // SPA fallback for any other path.
      const index = staticFile(join(clientDir, "index.html"), "no-cache");
      if (index) return index;
      return new Response("client not built; run `bun run build:standalone` first", { status: 503 });
    }
    return new Response("not found", { status: 404 });
  },
});

// Resume anything a previous process left mid-flight, then keep sweeping
// so a dead background job recovers even if nobody opens the page. The
// workspace read path runs the same watchdog, as it does in the space.
async function watchdog() {
  for (const action of ["recoverStuckUploads", "recoverInterruptedAnalyses"]) {
    try {
      await runtime.dispatch(action, {});
    } catch (error) {
      console.error(`watchdog ${action} failed:`, error instanceof Error ? error.message : error);
    }
  }
}
void watchdog();
setInterval(() => void watchdog(), 60_000);

console.log(`Chess Analyzer (standalone) listening on http://${server.hostname}:${server.port}`);
console.log(`Data directory: ${config.dataDir}`);
if (config.ai.provider === "stub") {
  console.log("AI provider: stub (canned OCR/coaching for smoke tests; set AI_PROVIDER + AI_API_KEY for real recognition)");
} else if (config.ai.provider && config.ai.apiKey) {
  console.log(`AI provider: ${config.ai.provider} (${config.ai.model})`);
} else {
  console.log("AI provider: not configured — set AI_PROVIDER and AI_API_KEY for scoresheet OCR and coaching writeups (see .env.example)");
}
