// Vision/text model access for the standalone server.
//
// The Muse space gets ctx.inference.complete from the platform; here the
// same call is served by a provider the operator chooses with environment
// variables (see .env.example): OpenAI, Anthropic, or Gemini, each with
// the operator's own API key. AI_BASE_URL can point at an
// OpenAI-compatible endpoint or a proxy. AI_PROVIDER=stub returns canned
// results so the whole pipeline can be smoke-tested without a key; it is
// never selected implicitly.
//
// Structured output: the Zod schema the action passes is converted to
// JSON Schema and included in the prompt, the model's JSON reply is
// parsed and validated against that same schema, and a validation
// failure is retried once with the error fed back. Callers therefore see
// exactly the typed value the space runtime would have returned, or an
// InferenceSchemaError they already know how to classify.
import { z } from "zod";
import { InferenceSchemaError } from "./shims/space-sdk";

export type InferenceImage = { dataBase64: string; mimeType: string; filename?: string; caption?: string };
export type InferenceOptions = {
  schema: z.ZodType;
  system?: string;
  images?: InferenceImage[];
  timeout_secs?: number;
};

export type AiConfig = {
  provider: "openai" | "anthropic" | "gemini" | "stub" | "";
  apiKey: string;
  model: string;
  baseUrl: string;
};

// Capture the native fetch before the Stockfish WASM engine loads: its
// Emscripten runtime overwrites globalThis.fetch, after which provider
// calls would fail with "fetch is not a function" (OCR before the first
// analysis works, coaching after it does not).
const nativeFetch = globalThis.fetch.bind(globalThis);

const PROVIDER_DEFAULTS = {
  openai: { model: "gpt-4o-mini", baseUrl: "https://api.openai.com/v1", keyEnv: "OPENAI_API_KEY" },
  anthropic: { model: "claude-sonnet-4-5", baseUrl: "https://api.anthropic.com", keyEnv: "ANTHROPIC_API_KEY" },
  gemini: { model: "gemini-2.0-flash", baseUrl: "https://generativelanguage.googleapis.com/v1beta", keyEnv: "GEMINI_API_KEY" },
} as const;

export function aiConfigFromEnv(env: Record<string, string | undefined> = process.env): AiConfig {
  const named = (env.AI_PROVIDER ?? "").trim().toLowerCase();
  let provider: AiConfig["provider"] = "";
  if (named === "openai" || named === "anthropic" || named === "gemini" || named === "stub") provider = named;
  else if (named) throw new Error(`AI_PROVIDER must be openai, anthropic, gemini, or stub (got "${named}").`);
  else if (env.OPENAI_API_KEY) provider = "openai";
  else if (env.ANTHROPIC_API_KEY) provider = "anthropic";
  else if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) provider = "gemini";
  if (!provider || provider === "stub") return { provider, apiKey: "", model: "", baseUrl: "" };
  const defaults = PROVIDER_DEFAULTS[provider];
  const apiKey = env.AI_API_KEY?.trim()
    || env[defaults.keyEnv]?.trim()
    || (provider === "gemini" ? env.GOOGLE_API_KEY?.trim() : "")
    || "";
  return {
    provider,
    apiKey,
    model: env.AI_MODEL?.trim() || defaults.model,
    baseUrl: (env.AI_BASE_URL?.trim() || defaults.baseUrl).replace(/\/+$/, ""),
  };
}

function stubResult(prompt: string): unknown {
  if (/scoresheet/i.test(prompt) && /transcribe/i.test(prompt)) {
    // A short, legal, fictional game so the upload -> OCR -> review path
    // can be exercised end to end without a real key or photo.
    const moves: Array<[string, string]> = [
      ["e4", "e5"], ["Nf3", "Nc6"], ["Bb5", "a6"], ["Ba4", "Nf6"], ["O-O", "Be7"],
      ["Re1", "b5"], ["Bb3", "d6"], ["c3", "O-O"], ["h3", "Nb8"], ["d4", "Nbd7"],
    ];
    return {
      headers: {
        white_name: process.env.PLAYER_NAME?.trim() || "Alex",
        black_name: "Opponent",
        event_date: "2025-01-01",
        white_confidence: 0.95, black_confidence: 0.95, event_date_confidence: 0.9,
      },
      rows: moves.map(([white, black], i) => ({
        page_index: 0,
        move_number: i + 1,
        white_raw: white, black_raw: black,
        white_confidence: 0.95, black_confidence: 0.95,
        row_y: 0.2 + i * 0.06,
        white_alts: [], black_alts: [],
      })),
      notes: "stub provider: canned transcript, not a real reading",
    };
  }
  return {
    summary_zh: "这是 stub 模式生成的占位复盘总结，仅用于验证分析管线接线正确，不代表真实的引擎讲解内容。",
    summary_en: "Placeholder review summary generated in stub mode to verify the analysis pipeline wiring; it is not a real coaching writeup.",
    coaching: [],
    positives: [],
  };
}

function extractJson(text: string): unknown {
  const cleaned = text.replace(/```(?:json)?/gi, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) throw new InferenceSchemaError("model reply contained no JSON object");
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    throw new InferenceSchemaError("model reply was not valid JSON");
  }
}

async function providerText(config: AiConfig, prompt: string, options: InferenceOptions): Promise<string> {
  const timeoutMs = Math.max(5, options.timeout_secs ?? 90) * 1000;
  const signal = AbortSignal.timeout(timeoutMs);
  const images = options.images ?? [];
  let response: Response;
  if (config.provider === "openai") {
    response = await nativeFetch(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({
        model: config.model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          ...(options.system ? [{ role: "system", content: options.system }] : []),
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              ...images.map((image) => ({
                type: "image_url",
                image_url: { url: `data:${image.mimeType};base64,${image.dataBase64}` },
              })),
            ],
          },
        ],
      }),
    });
    const body = await response.json().catch(() => null) as { choices?: Array<{ message?: { content?: string } }>; error?: { message?: string } } | null;
    if (!response.ok) throw new Error(`OpenAI request failed (${response.status}): ${body?.error?.message ?? "unknown error"}`);
    return body?.choices?.[0]?.message?.content ?? "";
  }
  if (config.provider === "anthropic") {
    response = await nativeFetch(`${config.baseUrl}/v1/messages`, {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        "x-api-key": config.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: config.model,
        max_tokens: 8192,
        temperature: 0,
        ...(options.system ? { system: options.system } : {}),
        messages: [{
          role: "user",
          content: [
            ...images.map((image) => ({
              type: "image",
              source: { type: "base64", media_type: image.mimeType, data: image.dataBase64 },
            })),
            { type: "text", text: prompt },
          ],
        }],
      }),
    });
    const body = await response.json().catch(() => null) as { content?: Array<{ type: string; text?: string }>; error?: { message?: string } } | null;
    if (!response.ok) throw new Error(`Anthropic request failed (${response.status}): ${body?.error?.message ?? "unknown error"}`);
    return (body?.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join("");
  }
  // Gemini
  response = await nativeFetch(`${config.baseUrl}/models/${encodeURIComponent(config.model)}:generateContent`, {
    method: "POST",
    signal,
    headers: { "content-type": "application/json", "x-goog-api-key": config.apiKey },
    body: JSON.stringify({
      ...(options.system ? { systemInstruction: { parts: [{ text: options.system }] } } : {}),
      contents: [{
        role: "user",
        parts: [
          { text: prompt },
          ...images.map((image) => ({ inline_data: { mime_type: image.mimeType, data: image.dataBase64 } })),
        ],
      }],
      generationConfig: { temperature: 0, responseMimeType: "application/json" },
    }),
  });
  const body = await response.json().catch(() => null) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    error?: { message?: string };
  } | null;
  if (!response.ok) throw new Error(`Gemini request failed (${response.status}): ${body?.error?.message ?? "unknown error"}`);
  return (body?.candidates?.[0]?.content?.parts ?? []).map((part) => part.text ?? "").join("");
}

export async function inferenceComplete<T>(config: AiConfig, prompt: string, options: InferenceOptions & { schema: z.ZodType<T> }): Promise<T> {
  if (config.provider === "stub") {
    return options.schema.parse(stubResult(prompt));
  }
  if (!config.provider || !config.apiKey) {
    throw new Error(
      "No AI provider is configured. Set AI_PROVIDER (openai, anthropic, or gemini) and AI_API_KEY in the environment "
      + "(see .env.example), then restart. Scoresheet OCR and coaching writeups need a vision model; "
      + "manual game import and Stockfish analysis work without one.",
    );
  }
  const jsonSchema = JSON.stringify(z.toJSONSchema(options.schema as z.ZodType));
  let instruction = `${prompt}\n\nRespond with a single JSON object that matches this JSON Schema exactly. `
    + `No markdown fences and no commentary.\nJSON Schema: ${jsonSchema}`;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    let text: string;
    try {
      text = await providerText(config, instruction, options);
    } catch (error) {
      // Surface the provider's own error (status, model, quota) in the
      // server log; the API key is never included.
      console.error(`AI provider ${config.provider} (${config.model}) request failed:`,
        error instanceof Error ? error.message : error);
      throw error;
    }
    try {
      return options.schema.parse(extractJson(text));
    } catch (error) {
      lastError = error;
      const detail = error instanceof z.ZodError
        ? error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")
        : error instanceof Error ? error.message : String(error);
      instruction = `${prompt}\n\nYour previous reply did not match the required JSON Schema (${detail}). `
        + `Reply again with a single JSON object matching this JSON Schema exactly. No markdown fences, no commentary.\nJSON Schema: ${jsonSchema}`;
    }
  }
  throw lastError instanceof InferenceSchemaError
    ? lastError
    : new InferenceSchemaError(lastError instanceof Error ? lastError.message : "model reply failed schema validation");
}
