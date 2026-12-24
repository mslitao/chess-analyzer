import { createRequire } from "node:module";
import { definePrivilegedContracts, definePrivilegedHandlers, z } from "@hatch/space-sdk";

export const privileged = definePrivilegedContracts({
  analyzePositions: {
    request: z.object({ fens: z.array(z.string()).min(1).max(16), depth: z.number().int().min(8).max(18) }),
    response: z.object({ plies: z.array(z.object({ eval_cp: z.number().int().nullable(), mate: z.number().int().nullable(), best_uci: z.string(), pv_uci: z.array(z.string()) })) }),
    timeoutMs: 180000,
  },
});

let enginePromise: Promise<any> | null = null;
let engineQueue: Promise<void> = Promise.resolve();

async function getEngine() {
  if (enginePromise) return enginePromise;
  enginePromise = (async () => {
    const runtimeGlobal = globalThis as any;
    runtimeGlobal.self ??= {};
    runtimeGlobal.self.location ??= { hash: "" };
    runtimeGlobal.self.location.hash ??= "";
    const require = createRequire(import.meta.url);
    const engineJs = require.resolve("stockfish/src/stockfish-17.1-lite-single-03e3232.js");
    const wasm = require.resolve("stockfish/src/stockfish-17.1-lite-single-03e3232.wasm");
    const init = require(engineJs);
    // The privileged executor reserves stdout for its JSON envelope. Emscripten's
    // startup banner must stay silent or the otherwise valid response cannot parse.
    const engine: any = {
      locateFile: (file: string) => file.includes(".wasm") ? wasm : engineJs,
      print: () => undefined,
      printErr: () => undefined,
    };
    const originalConsoleLog = console.log;
    console.log = () => undefined;
    try {
      const factory = init();
      const instance = await factory(engine);
      while (instance._isReady && !instance._isReady()) await new Promise((resolve) => setTimeout(resolve, 10));
      instance.sendCommand = (command: string) => setImmediate(() => instance.ccall("command", null, ["string"], [command], { async: /^go\b/.test(command) }));
      return instance;
    } finally {
      console.log = originalConsoleLog;
    }
  })();
  try { return await enginePromise; }
  catch (error) { enginePromise = null; throw error; }
}

async function withExclusiveEngine<T>(work: (engine: any) => Promise<T>) {
  const previous = engineQueue;
  let release!: () => void;
  engineQueue = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try { return await work(await getEngine()); }
  finally { release(); }
}

async function analyzeOne(engine: any, fen: string, depth: number) {
  return await new Promise<{ eval_cp: number | null; mate: number | null; best_uci: string; pv_uci: string[] }>((resolve, reject) => {
    let settled = false;
    let stopping = false;
    let latest = { eval_cp: null as number | null, mate: null as number | null, best_uci: "", pv_uci: [] as string[] };
    const turnSign = fen.split(" ")[1] === "b" ? -1 : 1;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      engine.listener = undefined;
      if (error) reject(error); else resolve(latest);
    };
    const timeout = setTimeout(() => {
      stopping = true;
      engine.sendCommand("stop");
      // Wait briefly for Stockfish's bestmove acknowledgement before the
      // mutex releases this singleton to another game.
      setTimeout(() => finish(new Error("Stockfish position timed out")), 2_000);
    }, 45_000);
    engine.listener = (value: unknown) => {
      for (const line of String(value).split("\n")) {
        const multiPv = line.match(/\smultipv\s+(\d+)/)?.[1];
        if (line.startsWith("info ") && line.includes(" score ") && (!multiPv || Number(multiPv) === 1)) {
          const cp = line.match(/ score cp (-?\d+)/)?.[1];
          const mate = line.match(/ score mate (-?\d+)/)?.[1];
          const pvText = line.match(/\spv\s+(.+)$/)?.[1]?.trim() ?? "";
          const pv = pvText ? pvText.split(/\s+/).filter(Boolean) : [];
          latest = {
            eval_cp: cp === undefined ? null : Number(cp) * turnSign,
            mate: mate === undefined ? null : Number(mate) * turnSign,
            best_uci: pv[0] ?? latest.best_uci,
            pv_uci: pv.length ? pv : latest.pv_uci,
          };
        }
        if (line.startsWith("bestmove ")) {
          latest.best_uci ||= line.split(/\s+/)[1] ?? "";
          finish(stopping ? new Error("Stockfish position timed out") : undefined);
        }
      }
    };
    engine.sendCommand(`position fen ${fen}`);
    engine.sendCommand(`go depth ${depth}`);
  });
}

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  async analyzePositions({ fens, depth }) {
    return await withExclusiveEngine(async (engine) => {
      const plies = [];
      for (const fen of fens) plies.push(await analyzeOne(engine, fen, depth));
      return { plies };
    });
  },
});
