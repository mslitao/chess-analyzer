// Builds the standalone client and server bundles.
//
// The only difference from the Muse space build is module resolution:
// "@hatch/space-sdk", its /client and /fields subpaths, and
// "@space/privileged" are aliased to the local shims in standalone/shims,
// which implement the same surface on top of public packages and local
// resources. Application code (client/src, server/src) is shared verbatim
// between the two deployments; there is no forked logic to keep in sync.
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import tailwind from "bun-plugin-tailwind";

const root = join(import.meta.dir, "..");
const dist = join(import.meta.dir, "dist");

const shimFor = (path: string): string | null => {
  if (path === "@hatch/space-sdk") return join(import.meta.dir, "shims/space-sdk.ts");
  if (path === "@hatch/space-sdk/client") return join(import.meta.dir, "shims/space-sdk-client.tsx");
  if (path === "@hatch/space-sdk/fields") return join(import.meta.dir, "shims/fields.ts");
  if (path === "@space/privileged") return join(import.meta.dir, "shims/privileged.ts");
  return null;
};

const aliasPlugin: Bun.BunPlugin = {
  name: "standalone-sdk-alias",
  setup(build) {
    build.onResolve({ filter: /^(@hatch\/space-sdk(\/.*)?|@space\/privileged)$/ }, (args) => {
      const path = shimFor(args.path);
      return path ? { path } : undefined;
    });
    // Bun resolves macro imports outside the plugin system, so the one
    // macro import in the client (actionFields, a build-time input-attr
    // derivation in the space build) is rewritten to the plain shim
    // import here.
    // Space action code may not read the process global, so actions.ts
    // carries literal PLAYER_NAME/OWNER_NAME defaults; the standalone
    // server bundle rewrites them to environment lookups. Together with
    // the macro rewrite below, these are the only source transforms in
    // either build, and both fail loudly if the source drifts.
    build.onLoad({ filter: /server\/src\/actions\.ts$/ }, async (args) => {
      const source = await Bun.file(args.path).text();
      const rewritten = source
        .replace(/const PLAYER_NAME = "[^"]*";/, 'const PLAYER_NAME = process.env.PLAYER_NAME?.trim().slice(0, 60) || "Alex";')
        .replace(/const OWNER_NAME = "[^"]*";/, 'const OWNER_NAME = process.env.OWNER_NAME?.trim().slice(0, 60) || "owner";');
      if (rewritten === source) throw new Error("PLAYER_NAME/OWNER_NAME defaults not found in actions.ts");
      return { contents: rewritten, loader: "ts" };
    });
    build.onLoad({ filter: /client\/src\/App\.tsx$/ }, async (args) => {
      const source = await Bun.file(args.path).text();
      const macroImport = 'from "@hatch/space-sdk/fields" with { type: "macro" }';
      if (!source.includes(macroImport)) throw new Error("actionFields macro import not found in App.tsx");
      return {
        contents: source.replace(macroImport, `from ${JSON.stringify(join(import.meta.dir, "shims/fields.ts"))}`),
        loader: "tsx",
      };
    });
  },
};

rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, "client"), { recursive: true });

const client = await Bun.build({
  entrypoints: [join(root, "client/src/main.tsx")],
  outdir: join(dist, "client"),
  target: "browser",
  minify: true,
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  plugins: [aliasPlugin, tailwind],
});
if (!client.success) {
  for (const log of client.logs) console.error(log);
  process.exit(1);
}
copyFileSync(join(import.meta.dir, "index.html"), join(dist, "client/index.html"));

const server = await Bun.build({
  entrypoints: [join(import.meta.dir, "server.ts")],
  outdir: dist,
  target: "bun",
  minify: false,
  // The Stockfish WASM engine is loaded from node_modules at runtime by
  // server/src/privileged.ts; bundling it would break its file lookup.
  external: ["stockfish", "stockfish/*"],
  plugins: [aliasPlugin],
});
if (!server.success) {
  for (const log of server.logs) console.error(log);
  process.exit(1);
}

console.log("standalone build complete: standalone/dist/server.js + standalone/dist/client/");
