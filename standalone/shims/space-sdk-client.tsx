// Standalone stand-in for "@hatch/space-sdk/client".
//
// Implements the four things the client uses: the typed action RPC client
// (POST {action, args} to ./actions, same wire shape as the space
// runtime), fileToBase64, a QueryClient, and SafeAreaTopScrim (a no-op
// outside the Muse shell, where there is no hosting chrome to scrim).
import { QueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";

export const spaceQueryClient = new QueryClient();

export function SafeAreaTopScrim(_props: { backgroundColor?: string }): ReactNode {
  return null;
}

export async function fileToBase64(file: Blob): Promise<{ dataBase64: string; mimeType: string }> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return { dataBase64: btoa(binary), mimeType: file.type || "application/octet-stream" };
}

export type ApiRequest<TClient, TName extends keyof TClient> =
  TClient[TName] extends (args: infer I) => unknown ? I : never;
export type ApiResponse<TClient, TName extends keyof TClient> =
  TClient[TName] extends (...args: never[]) => Promise<infer O> ? O : never;

export function setFailureNoticeText(_fn: unknown): void {
  // Mutation failures surface through each mutation's onError in this app;
  // there is no shell notice to reword in the standalone build.
}

type ActionArgs<T> = T extends { request: { _input: infer I } } ? I : never;
type ActionResult<T> = T extends { response: { _output: infer O } } ? O : never;

export function createActionClient<TActions>(): {
  [K in keyof TActions]: (args: ActionArgs<TActions[K]>) => Promise<ActionResult<TActions[K]>>;
} {
  return new Proxy({}, {
    get: (_target, action: string) => async (args: unknown) => {
      const response = await fetch("./actions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, args: args ?? {} }),
      });
      const payload = await response.json().catch(() => null) as { error?: string } | null;
      if (!response.ok) {
        throw new Error(payload?.error || `Request failed (${response.status}). Please retry.`);
      }
      return payload;
    },
  }) as never;
}
