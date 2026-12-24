// Standalone stand-in for @hatch/space-sdk.
//
// The space build resolves "@hatch/space-sdk" to the Muse runtime SDK; the
// standalone build (standalone/build.ts) aliases it to this file instead.
// Only the surface server/src/actions.ts and server/src/privileged.ts use
// is implemented: defineAction is an identity wrapper (the standalone
// server validates request/response with the same Zod schemas), z is the
// public zod package, and InferenceSchemaError keeps the same `is` check
// the OCR pipeline uses to classify failures.
import { z } from "zod";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";

export { z };

export class InferenceSchemaError extends Error {
  readonly isInferenceSchemaError = true;
  static is(error: unknown): error is InferenceSchemaError {
    return error instanceof InferenceSchemaError
      || (typeof error === "object" && error !== null
        && (error as { isInferenceSchemaError?: unknown }).isInferenceSchemaError === true);
  }
}

// The runtime context shape actions.ts relies on. The standalone server
// (standalone/runtime.ts) constructs one of these per dispatch; the Muse
// runtime constructs its own. Keeping the shape identical is what lets a
// single actions.ts serve both deployments. executePrivileged is
// intentionally loose here: the concrete engine handler is supplied by
// whichever runtime is hosting the actions.
export type Ctx = {
  db: <T extends Record<string, unknown>>() => BunSQLiteDatabase<T>;
  blobs: {
    put: (key: string, bytes: Uint8Array, options?: { contentType?: string }) => Promise<void>;
    delete: (key: string) => Promise<void>;
    getUrl: (key: string, options?: { expiresInSeconds?: number }) => Promise<string>;
  };
  inference: {
    complete: <T>(prompt: string, options: {
      schema: z.ZodType<T>;
      system?: string;
      images?: Array<{ dataBase64: string; mimeType: string; filename?: string; caption?: string }>;
      timeout_secs?: number;
    }) => Promise<T>;
  };
  agent: {
    spawnTask: (prompt: string, options: { expectsAction: string; dedupeKey?: string }) => Promise<{ ok: boolean; taskId?: string }>;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  executePrivileged: (descriptor: { name: string }, args: unknown) => Promise<any>;
  invalidateQueries: () => void;
  viewer?: { isOwner?: boolean };
};

export type ActionDefinition<Req extends z.ZodType = z.ZodType, Res extends z.ZodType = z.ZodType> = {
  description: string;
  request: Req;
  response: Res;
  privileged?: unknown[];
  handler: (ctx: Ctx, args: z.infer<Req>) => Promise<z.infer<Res>>;
};

export function defineAction<Req extends z.ZodType, Res extends z.ZodType>(
  definition: ActionDefinition<Req, Res>,
): ActionDefinition<Req, Res> {
  return definition;
}

export type ActionsModule = Record<string, ActionDefinition>;

export function definePrivilegedContracts<T extends Record<string, unknown>>(contracts: T): { [K in keyof T]: { name: K } & T[K] } {
  const out = {} as Record<string, unknown>;
  for (const [name, contract] of Object.entries(contracts)) out[name] = { name, ...(contract as object) };
  return out as { [K in keyof T]: { name: K } & T[K] };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function definePrivilegedHandlers<T extends Record<string, (args: any) => Promise<any>>>(_contracts: unknown, handlers: T): T {
  return handlers;
}
