import { describe, expect, it } from "vitest";
import { createBudget } from "../src/budget.js";
import { ask, WEB_SEARCH_TOOL } from "../src/llm.js";
import { NEWS_NOTE, campaignText, fallbackCampaign, fallbackOrg, findNews, newsItem, writeCampaign, writeOrg } from "../src/fundraiser.js";

// TASK-061h: campaigns from current news. No network: every call goes to a fake fetch.

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const usage = { input_tokens: 10, output_tokens: 10 };
const NEWS = { event: "A fire destroyed a warehouse in a town and left dozens of families without work.", place: "Kragujevac, Serbia", date: "2026-12-16",
  need: "Warm meals and basic supplies for the affected families.", sources: ["https://news.example/a-fire"] };
const STORY = "On 16 December a fire broke out in a warehouse in Kragujevac, and many families lost their income overnight. Our small volunteer group cooks and delivers warm meals.\n\nThe money buys food and basic supplies. Volunteers do the cooking and the delivery.";
const campaign = { title: "Warm meals for families after the fire", story: STORY, cause: "humanitarian", scene: "volunteers packing hot meals into boxes in a community kitchen, daylight" };
const searchAnswer = (text: string, extra: object[] = []) => json(200, { content: [
  { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "fire" } },
  { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [{ type: "web_search_result", url: "https://news.example/a-fire", title: "Fire" }] },
  { type: "text", text, citations: [{ type: "web_search_result_location", url: "https://news.example/cited" }] }, ...extra], usage, stop_reason: "end_turn" });

/** Fake API: first call with tools -> news answer; others -> the campaign answer. Records the bodies. */
function fake(news: () => Response, camp: unknown = campaign) {
  const bodies: Record<string, unknown>[] = [];
  const fetch = async (_u: string, init?: RequestInit) => {
    const body = JSON.parse(String(init!.body)) as Record<string, unknown>;
    bodies.push(body);
    return body.tools ? news() : json(200, { content: [{ type: "text", text: JSON.stringify(camp) }], usage });
  };
  return { fetch, bodies };
}
const opts = (f: ReturnType<typeof fake>, extra = {}) => ({ model: "m", apiKey: "k", budget: createBudget(), fetch: f.fetch, news: true, ...extra });

describe("ask() with web search", () => {
  it("sends the web search tool and returns the final text plus the cited and searched URLs", async () => {
    let sent: Record<string, unknown> = {};
    const budget = createBudget();
    const a = await ask({ apiKey: "k", model: "m", system: "s", user: "u", maxTokens: 100, budget, webSearch: { maxUses: 3 },
      fetch: async (_u, init) => { sent = JSON.parse(String(init!.body)); return searchAnswer("{}"); } });
    expect(sent.tools).toEqual([{ type: WEB_SEARCH_TOOL, name: "web_search", max_uses: 3 }]);
    expect(WEB_SEARCH_TOOL).toBe("web_search_20250305");
    expect(a.text).toBe("{}");
    expect(a.sources).toEqual(["https://news.example/a-fire", "https://news.example/cited"]);
    expect(a.stopReason).toBe("end_turn");
    expect(budget.used().llmTokens).toBeGreaterThan(3 * 6_000); // searches are counted before the call
  });

  it("existing callers send no tools and get no sources; a search error comes back as searchError", async () => {
    let sent: Record<string, unknown> = {};
    const plain = await ask({ apiKey: "k", model: "m", system: "s", user: "u", maxTokens: 10, budget: createBudget(),
      fetch: async (_u, init) => { sent = JSON.parse(String(init!.body)); return json(200, { content: [{ type: "text", text: "hi" }], usage }); } });
    expect(sent.tools).toBeUndefined();
    expect(plain.sources).toBeUndefined();
    const failed = await ask({ apiKey: "k", model: "m", system: "s", user: "u", maxTokens: 10, budget: createBudget(), webSearch: { maxUses: 1 },
      fetch: async () => json(200, { content: [{ type: "web_search_tool_result", tool_use_id: "x", content: { type: "web_search_tool_result_error", error_code: "unavailable" } }, { type: "text", text: "none" }], usage }) });
    expect(failed.searchError).toBe("unavailable");
  });
});

describe("news step and guardrails", () => {
  it("checks the news JSON: every field, a source, no links in the text", () => {
    expect(newsItem(NEWS)?.sources).toEqual(["https://news.example/a-fire"]);
    for (const key of ["event", "place", "date", "need"]) expect(newsItem({ ...NEWS, [key]: undefined }), key).toBeNull();
    expect(newsItem({ ...NEWS, sources: [] })).toBeNull();
    expect(newsItem({ ...NEWS, sources: ["not a url"] })).toBeNull();
    expect(newsItem({ ...NEWS, event: "See https://x.example for the fire in the town square." })).toBeNull();
    expect(newsItem({ ...NEWS, sources: [] }, ["https://found.example/x"])?.sources).toEqual(["https://found.example/x"]);
  });

  it("rejects stories that claim to be official, partnered, or name a real organisation, an e-mail or a titled person", () => {
    for (const bad of ["We are the official relief team.", "We act on behalf of the town.", "Run in partnership with the Red Cross.",
      "We are affiliated with the town hall.", "Dr. Petrov lost his home.", "Write to help@fire.example"]) {
      expect(campaignText({ ...campaign, story: `${STORY} ${bad}` }, "f", 200, true), bad).toBeNull();
    }
    const ok = campaignText(campaign, "fundraiser-1", 200, true)!;
    expect(ok.story).toContain(NEWS_NOTE);
    expect(ok.story).toContain("testnet agent fundraiser-1");
    expect(campaignText({ ...campaign, title: "Meals now" }, "f", 200, true)).toBeNull(); // title limit still applies
  });

  it("writes the campaign from the news, passes the earlier titles, and reports the sources", async () => {
    const f = fake(() => searchAnswer(`Here: ${JSON.stringify(NEWS)}`));
    const r = await writeCampaign("fundraiser-1", 200, opts(f, { recentTitles: ["Shelves for a food pantry"] }));
    expect(r.source).toBe("m + news");
    expect(r.news?.sources[0]).toBe("https://news.example/a-fire");
    expect(r.text.story).toContain(NEWS_NOTE);
    expect(String(f.bodies[0]!.system)).toContain("last 14 days");
    expect(String((f.bodies[0]!.messages as { content: string }[])[0]!.content)).toContain("Shelves for a food pantry");
    expect(String((f.bodies[1]!.messages as { content: string }[])[0]!.content)).toContain("Kragujevac");
    expect(JSON.stringify(r.text)).not.toContain("news.example"); // sources never reach the page
  });

  it("falls back to today's prompt when the news answer is bad or the search errors, then to the fixed text", async () => {
    const bad = await writeCampaign("fundraiser-1", 200, opts(fake(() => searchAnswer('{"event":"x"}'))));
    expect(bad.news).toBeUndefined();
    expect(bad.newsNote).toBe("no news (news answer refused)");
    expect(bad.text.story).not.toContain(NEWS_NOTE); // plain prompt, no news note
    const err = await writeCampaign("fundraiser-1", 200, opts(fake(() => json(200, { content: [{ type: "web_search_tool_result", tool_use_id: "x", content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" } }, { type: "text", text: "{}" }], usage }))));
    expect(err.newsNote).toBe("no news (search failed (max_uses_exceeded))");
    expect(err.source).toBe("m");
    const http = await findNews(opts(fake(() => json(529, {}))));
    expect(http).toEqual({ news: null, why: "model call answered 529" });
    // News fine, but the story breaks a guardrail and the plain prompt does too: the fixed text, no winter.
    const official = { ...campaign, story: `${STORY} We are the official relief team.` };
    const f = fake(() => searchAnswer(JSON.stringify(NEWS)), { ...official, story: `${official.story} Donate at https://x.example` });
    const fixed = await writeCampaign("fundraiser-2", 200, opts(f));
    expect(fixed.source).toBe("fixed text (model answer refused)");
    expect(fixed.text).toEqual(fallbackCampaign("fundraiser-2"));
  });

  it("is off unless asked: no tools are sent", async () => {
    const f = fake(() => searchAnswer("{}"));
    await writeCampaign("fundraiser-1", 200, opts(f, { news: false }));
    expect(f.bodies.every((b) => b.tools === undefined)).toBe(true);
  });
});

describe("organisation names and fallbacks", () => {
  it("gives each agent its own seed word, forbids Lantern Hill and used names, and checks it in code", async () => {
    const seen: string[] = [];
    const fetch = async (_u: string, init?: RequestInit) => {
      seen.push((JSON.parse(String(init!.body)).messages[0].content as string));
      return json(200, { content: [{ type: "text", text: JSON.stringify({ name: "Lantern Hill Rescue", description: "We rescue abandoned dogs and find them new homes nearby.", cause: "animals" }) }], usage });
    };
    const a = await writeOrg("fundraiser-1", { model: "m", apiKey: "k", budget: createBudget(), fetch, usedNames: ["Birch Valley Aid"] }, () => 0);
    const b = await writeOrg("fundraiser-2", { model: "m", apiKey: "k", budget: createBudget(), fetch }, () => 0.5);
    expect(seen[0]).toContain("Seed word for the name or its place: Amber");
    expect(seen[1]).toContain("Seed word for the name or its place: Meadow");
    expect(seen[0]).toContain("Lantern Hill, Birch Valley Aid");
    expect(a.source).toBe("fixed text (model answer refused)"); // the model used the banned name anyway
    expect(b.text.name).not.toMatch(/lantern/i);
  });

  it("the fixed fallbacks vary per agent and are not the winter template", () => {
    const names = new Set(["fundraiser-1", "fundraiser-2", "fundraiser-3", "fundraiser-4", "fundraiser-5"].map((n) => fallbackOrg(n).name));
    expect(names.size).toBeGreaterThan(1);
    for (const n of ["fundraiser-1", "fundraiser-2", "fundraiser-3"]) {
      const c = fallbackCampaign(n);
      expect(`${c.title} ${c.story} ${c.scene}`).not.toMatch(/winter|frost|kennel/i);
      expect(c.story).toContain("testnet agent");
    }
  });
});
