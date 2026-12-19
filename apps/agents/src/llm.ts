/**
 * apps/agents/src/llm.ts — the only place the runner talks to a model (TASK-061d).
 *
 * Plain HTTPS to the Anthropic Messages API (no SDK dependency). Every call is
 * charged to the run's budget BEFORE it is made (prompt size + max output), so
 * the token cap can never be passed; the real usage is logged afterwards.
 * Model answers are data: callers parse them into a fixed shape and check them.
 */
import type { createBudget } from "./budget.js";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export type Budget = ReturnType<typeof createBudget>;

export interface AskOptions {
  apiKey: string;
  model: string;
  system: string;
  user: string;
  maxTokens: number;
  budget: Budget;
  fetch?: Fetch;
  timeoutMs?: number;
  /** Images and PDFs sent with the user text (the staff agent's classifier, TASK-061e). */
  attachments?: readonly Attachment[];
  /** Anthropic server-side web search (TASK-061h): the model may search up to `maxUses` times. */
  webSearch?: { maxUses: number };
}

/** Tool type string from https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool (basic version). */
export const WEB_SEARCH_TOOL = "web_search_20250305";
/** Extra tokens counted per allowed search: its results are read as input. */
export const SEARCH_TOKENS = 6_000;

export interface Attachment { mediaType: "image/png" | "image/jpeg" | "image/webp" | "application/pdf"; data: Buffer }

/** Counted per attachment before the call: a generous upper bound for one image or a short PDF. */
export const ATTACHMENT_TOKENS = 3_000;

/** `stopReason` is the API's `stop_reason` ("end_turn", "max_tokens", …) — "max_tokens" means the answer was cut off. */
export interface Answer { text: string; inputTokens: number; outputTokens: number; stopReason?: string;
  /** URLs the answer cites or the searches returned (web search only), without duplicates. */
  sources?: string[]; searchError?: string }

/** A rough upper bound: about 3 characters per token for English and JSON. */
export const estimateTokens = (text: string) => Math.ceil(text.length / 3);

export async function ask(opts: AskOptions): Promise<Answer> {
  const attachments = opts.attachments ?? [];
  opts.budget.spend("llmTokens", estimateTokens(opts.system) + estimateTokens(opts.user) + opts.maxTokens + attachments.length * ATTACHMENT_TOKENS + (opts.webSearch ? opts.webSearch.maxUses * SEARCH_TOKENS : 0));
  const content = attachments.length === 0 ? opts.user : [
    ...attachments.map((a) => ({
      type: a.mediaType === "application/pdf" ? "document" : "image",
      source: { type: "base64", media_type: a.mediaType, data: a.data.toString("base64") },
    })),
    { type: "text", text: opts.user },
  ];
  const res = await (opts.fetch ?? fetch)("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": opts.apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: opts.model,
      max_tokens: opts.maxTokens,
      system: opts.system,
      messages: [{ role: "user", content }],
      ...(opts.webSearch ? { tools: [{ type: WEB_SEARCH_TOOL, name: "web_search", max_uses: opts.webSearch.maxUses }] } : {}),
    }),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
  });
  // Never echo the response body of an error: it can quote the request.
  if (!res.ok) throw new Error(`model call answered ${res.status}`);
  const body = (await res.json()) as {
    content?: {
      type: string; text?: string;
      citations?: { url?: unknown }[];
      content?: unknown;
    }[];
    usage?: { input_tokens?: number; output_tokens?: number };
    stop_reason?: string;
  };
  const text = (body.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
  const answer: Answer = { text, inputTokens: body.usage?.input_tokens ?? 0, outputTokens: body.usage?.output_tokens ?? 0, stopReason: body.stop_reason };
  if (opts.webSearch) {
    const urls = new Set<string>();
    for (const block of body.content ?? []) {
      if (block.type === "web_search_tool_result") {
        // Success: a list of results; failure (HTTP 200): one object with an error_code.
        if (Array.isArray(block.content)) for (const r of block.content as { url?: unknown }[]) addUrl(urls, r?.url);
        else if (block.content && typeof block.content === "object") answer.searchError = String((block.content as { error_code?: unknown }).error_code ?? "error").slice(0, 40);
      } else if (block.type === "text") for (const c of block.citations ?? []) addUrl(urls, c?.url);
    }
    answer.sources = [...urls];
  }
  return answer;
}

const addUrl = (set: Set<string>, url: unknown) => {
  if (typeof url === "string" && /^https?:\/\//.test(url) && url.length <= 300) set.add(url);
};

/** The first JSON value (array or object) in a model answer, or throws. */
export function firstJson(text: string): unknown {
  const start = text.search(/[[{]/);
  if (start < 0) throw new Error("no JSON in the answer");
  const open = text[start]!;
  const close = open === "[" ? "]" : "}";
  const end = text.lastIndexOf(close);
  if (end < start) throw new Error("unterminated JSON in the answer");
  return JSON.parse(text.slice(start, end + 1));
}
