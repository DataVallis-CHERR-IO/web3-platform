/**
 * apps/agents/src/fundraiser.ts — the fundraiser persona (TASK-061e, part 1).
 *
 *   start-organisation: register an organisation with KYB files, see it waiting for review
 *   start-campaign:     with a verified organisation, save a draft, add a cover, submit it
 *
 * Fixed Playwright steps. The task's model (explore tier) only writes the
 * texts, as data: the answer is parsed into a fixed shape and checked
 * (`checkText`); anything off — no key, budget, bad JSON, a link, an address,
 * a number that looks like an account or phone — uses the fixed text instead.
 * Every text says it was made by a testnet agent; the organisation and its
 * campaigns are marked demo by the app (TASK-061c), so they never look real.
 *
 * Load limits (ADR-063 budget): one application or one campaign in flight
 * per fundraiser — nothing new while one is waiting for review or is a draft —
 * plus the run's caps (organisations 1, campaigns 3). The KYB files are drawn
 * by the browser itself (page.pdf / screenshot) and say "TEST DOCUMENT". The
 * cover is a FLUX.2 [pro] photo when the run has FAL_KEY (cover.ts), else a
 * drawn "TEST DOCUMENT" card too.
 */
import type { Page } from "playwright";
import { ORGANIZATION_CAUSES, type OrganizationCause } from "@cherrio/shared";
import { shot, signIn } from "./browser.js";
import { FAL_MODEL, makeCover } from "./cover.js";
import type { FlowContext } from "./flows.js";
import { ask, firstJson, type Budget } from "./llm.js";
import { BudgetExceeded } from "./budget.js";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** English labels of the causes on both forms (`organizations.form.causeNames`). */
export const CAUSE_LABELS: Record<OrganizationCause, string> = {
  humanitarian: "Humanitarian aid",
  medical: "Health and medical care",
  disasters: "Disaster relief",
  animals: "Animals",
  climate: "Climate and nature",
  children: "Children and youth",
  education: "Education",
  poverty: "Poverty and hunger",
  community: "Local community",
};

export const COUNTRY = { search: "Sloven", option: "Slovenia" } as const;

export interface OrgText { name: string; description: string; cause: OrganizationCause }
/** `scene`: one line for the cover photo (FLUX.2 [pro]); never shown on the page. */
export interface CampaignText { title: string; story: string; cause: OrganizationCause; scene: string }

/** Links, e-mail, wallet or long numbers (account, phone) never go into a submission. */
const FORBIDDEN = /https?:\/\/|www\.|\S+@\S+\.\S+|0x[0-9a-f]{6,}|\d[\d\s-]{6,}\d/i;

export const marker = (agent: string, what: "organisation" | "campaign") =>
  `Created by the CHERR.IO testnet agent ${agent}. This is not a real ${what}.`;

/** Checks one model text against its length range; null when it does not fit. */
export function checkText(value: unknown, min: number, max: number, oneLine = false): string | null {
  if (typeof value !== "string") return null;
  // A name or title is one line: a line break would be flattened by the input (false "not shown" bug)
  // and could start a new workflow command in the log.
  if (oneLine && /[\r\n]/.test(value)) return null;
  const text = value.replace(/\r\n/g, "\n").replace(/[^\S\n]+/g, " ").trim();
  if (text.length < min || text.length > max) return null;
  if (FORBIDDEN.test(text)) return null;
  return text;
}

const isCause = (v: unknown): v is OrganizationCause => typeof v === "string" && (ORGANIZATION_CAUSES as readonly string[]).includes(v);

/** The agent's suffix and the marker are added here, so the model cannot leave them out. */
export function orgText(raw: unknown, agent: string): OrgText | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const name = checkText(r.name, 4, 60, true);
  const description = checkText(r.description, 40, 500);
  if (!name || !description || !isCause(r.cause)) return null;
  return { name: `${name} (testnet)`, description: `${description}\n\n${marker(agent, "organisation")}`, cause: r.cause };
}

/** Money in a text: "€200", "200 €", "200 euros", "EUR 200", dollars, or amounts in words. */
const AMOUNT = /(?:€|\bEUR\b)\s?(\d[\d,.]*)|(\d[\d,.]*)\s?(?:€|euros?\b|EUR\b)/gi;
const OTHER_MONEY = /\$|\bUSD\b|\bdollars?\b|\b(?:hundreds?|thousands?)\b/i;

/**
 * True when every amount the text names is exactly the campaign's goal (€ whole units). The goal is
 * chosen before the text is written; a story naming another amount contradicts the goal field, and
 * the staff agent's review holds it (run 45683594846 held both crew campaigns for that reason).
 */
export function amountsMatchGoal(text: string, goalEur: number): boolean {
  if (OTHER_MONEY.test(text)) return false;
  for (const m of text.matchAll(AMOUNT)) {
    const digits = (m[1] ?? m[2] ?? "").replace(/[.,]$/, "").replace(/,/g, "");
    if (!/^\d+(\.00)?$/.test(digits) || Number.parseInt(digits, 10) !== goalEur) return false;
  }
  return true;
}

/** What a news-based story must never claim or name (TASK-061h): official status, partners, well-known real organisations. */
const NEWS_FORBIDDEN =
  /\bofficial(?:ly)?\b|on behalf of|in partnership with|partner(?:ed|ing)? with|affiliated|\b(?:Red Cross|Red Crescent|UNICEF|UNHCR|Caritas|Doctors Without Borders|M[eé]decins Sans Fronti[eè]res|World Health Organi[sz]ation|Save the Children)\b/i;
/** Titles such as "Mr Petrov" or "Dr. Anna Novak": a private person named. */
const PERSON_NAME = /\b(?:Mr|Mrs|Ms|Miss|Dr|Prof)\.?\s+[A-Z][a-z]+/;
export const NEWS_NOTE = "This is a testnet example inspired by real news; the charity in this story is fictional.";

export function campaignText(raw: unknown, agent: string, goalEur?: number, fromNews = false): CampaignText | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const title = checkText(r.title, 10, 90, true);
  const story = checkText(r.story, 120, 1500);
  if (!title || !story || !isCause(r.cause)) return null;
  if (goalEur !== undefined && !amountsMatchGoal(`${title}\n${story}`, goalEur)) return null;
  // A missing or odd scene does not cost a good text: the photo then shows the title's project.
  const scene = checkText(r.scene, 20, 200, true) ?? `a small charity project: ${title}`;
  if (fromNews) {
    if (NEWS_FORBIDDEN.test(`${title}\n${story}`) || PERSON_NAME.test(`${title}\n${story}`)) return null;
    // The note is added here, so the model cannot leave it out; the marker stays too.
    return { title, story: `${story}\n\n${NEWS_NOTE}\n\n${marker(agent, "campaign")}`, cause: r.cause, scene };
  }
  return { title, story: `${story}\n\n${marker(agent, "campaign")}`, cause: r.cause, scene };
}

const FALLBACK_ORGS: { name: string; description: string; cause: OrganizationCause }[] = [
  { name: "Willow Bend Food Pantry", description: "A volunteer pantry that hands out groceries and hot meals to neighbours who are short of money this month.", cause: "poverty" },
  { name: "Harbour Light Rescue Team", description: "A small volunteer team that trains first responders and keeps emergency kits ready for floods and storms in our area.", cause: "disasters" },
  { name: "Open Door Homework Club", description: "A neighbourhood club where volunteers help children with homework and lend them books and school supplies.", cause: "education" },
  { name: "Birch Valley Animal Shelter", description: "A small volunteer shelter that takes in abandoned dogs and cats, treats them and finds them a home.", cause: "animals" },
];
const FALLBACK_CAMPAIGNS: CampaignText[] = [
  { title: "Shelves and a fridge for a neighbourhood food pantry", cause: "poverty",
    story: "Our pantry gives out groceries twice a week to families who are short of money. Donated food is stacked on the floor and a part of it spoils.\n\nWith this campaign we buy sturdy shelves and a second fridge, so more fresh food reaches people. Volunteers set everything up.",
    scene: "volunteers sorting donated vegetables and tins on wooden shelves in a small community pantry, daylight" },
  { title: "Emergency kits for families after flooding", cause: "disasters",
    story: "When rivers rise in our region, some families leave home with nothing. Our team keeps ready boxes with blankets, torches, water and basic hygiene items.\n\nThe money buys materials for new boxes and a dry shelf to store them. Volunteers pack and deliver them.",
    scene: "volunteers packing blankets and water bottles into cardboard boxes in a community hall, natural light" },
  { title: "School supplies for a homework club", cause: "education",
    story: "Our club meets three afternoons a week in a rented room. Children come with half-empty bags and no place to do homework quietly.\n\nWe want to buy desk lamps, notebooks and books. Volunteers keep the room open and help with lessons.",
    scene: "a bright community room with a long table, notebooks and pencils laid out, no people in the frame" },
];
const pick = <T,>(list: readonly T[], agent: string): T => list[[...agent].reduce((n, c) => n + c.charCodeAt(0), 0) % list.length]!;

export const fallbackOrg = (agent: string): OrgText => {
  const o = pick(FALLBACK_ORGS, agent);
  return { name: `${o.name} (testnet)`, description: `${o.description}\n\n${marker(agent, "organisation")}`, cause: o.cause };
};

export const fallbackCampaign = (agent: string): CampaignText => {
  const c = pick(FALLBACK_CAMPAIGNS, agent);
  return { ...c, story: `${c.story}\n\n${marker(agent, "campaign")}` };
};

const ORG_SYSTEM = `You invent a small, fictional charity for a test network of a donation platform.
Answer with ONLY a JSON object: {"name": "...", "description": "...", "cause": "..."}.
- name: 4 to 50 characters, an ordinary charity name; not a real organisation, person or brand;
- description: 60 to 400 characters of plain English about what it does;
- cause: one of ${ORGANIZATION_CAUSES.join(", ")};
- no links, e-mail addresses, phone or account numbers, wallet addresses;
- be original: use the place word and the cause hint given in the request, and never reuse a name from the "do not use" list ("Lantern Hill" is always on it).`;

/** Words that give each fundraiser a different name (and a different kind of work). */
export const SEED_WORDS = ["Amber", "Birch", "Cedar", "Danube", "Elm", "Falcon", "Garnet", "Harbour", "Iris", "Juniper", "Kestrel", "Linden",
  "Meadow", "Nettle", "Orchard", "Pine", "Quarry", "Reed", "Sorrel", "Thistle", "Upland", "Violet", "Willow", "Yarrow"];
const BANNED_ORG = /lantern\s+hill/i;

const CAMPAIGN_SYSTEM = `You write one fundraising campaign for a small fictional charity on a test network of a donation platform.
Answer with ONLY a JSON object: {"title": "...", "story": "...", "cause": "...", "scene": "..."}.
- title: 15 to 80 characters, says what the money is for; a plain headline, not a slogan;
- story: 200 to 1200 characters of plain English, two or three paragraphs separated by an empty line;
- the goal is given in the request; if the title or story mentions the amount, write it exactly as given (for example €200) — never another amount, a range, words like "a few hundred", or another currency;
- name no prices or costs per item (for example "€15 per blanket"): the goal is the only amount in the text, any other amount and the text is thrown away;
- cause: one of ${ORGANIZATION_CAUSES.join(", ")};
- scene: 30 to 180 characters, one line describing a plain documentary photo for the cover (what is in the picture, where, light); no text or signs in the picture, no faces;
- no real people, brands or places that identify someone; no links, e-mail addresses, phone or account numbers, wallet addresses; no urgency or secrecy;
- no season in the title unless the request says so; vary the subject, do not write about winter, kennels or shelters unless asked.`;

const NEWS_SYSTEM = `You search the web for ONE current humanitarian need and report it as data.
Find ONE need from the last 14 days, reported by reputable news (a disaster, accident, conflict aftermath or health emergency), in Europe or worldwide, that a small local charity could plausibly respond to.
Answer with ONLY a JSON object: {"event": "...", "place": "...", "date": "...", "need": "...", "sources": ["https://..."]}.
- event: one plain sentence, no graphic detail, no names of victims or private persons;
- place: city, region or country; date: when it happened (for example 2026-12-17);
- need: what a small charity could do or buy to help, one sentence;
- sources: one to three article URLs you actually found.`;

const NEWS_CAMPAIGN_SYSTEM = `You write one fundraising campaign for a small FICTIONAL local charity that responds to a real current event, on a test network of a donation platform.
Answer with ONLY a JSON object: {"title": "...", "story": "...", "cause": "...", "scene": "..."}.
- title: 15 to 80 characters, says what the money is for, a plain headline;
- story: 200 to 1200 characters of plain English, two or three paragraphs separated by an empty line; the first paragraph says what happened and where (the place may be named), the next what our small charity does and what the money buys; warm, factual, not sensational;
- the goal is given in the request; if you mention an amount write it exactly as given (for example €200), never another amount, price per item, range or currency; the goal is the only number in the text;
- cause: one of ${ORGANIZATION_CAUSES.join(", ")};
- scene: 30 to 180 characters, one line describing a plain documentary photo of the RESPONSE: volunteers, supplies, the place of the help; never the victims or their faces, nothing graphic; no text or signs, no logos;
- never name victims or private persons; never name a real organisation, company, government body or brand as the fundraiser or a partner; never say the charity is official, affiliated or acting on behalf of anyone;
- no links, e-mail addresses, phone or account numbers, wallet addresses; no urgency or secrecy; no season unless the event is seasonal.`;

export interface WriteOptions {
  model: string | null; apiKey?: string; budget: Budget; fetch?: Fetch;
  /** fal.ai key for a real cover photo (crew runs only); without it the cover is drawn. */
  falKey?: string;
  /** Test seam for the cover photo. */
  cover?: (scene: string) => Promise<Buffer>;
  /** Write the campaign from a current real-world need found by web search (TASK-061h). Off by default. */
  news?: boolean;
  /** Titles this fundraiser already has: the news step is asked for a different event. */
  recentTitles?: readonly string[];
  /** Organisation names already used: not used again. */
  usedNames?: readonly string[];
}

/** A current need found by web search; every field is checked. */
export interface NewsItem { event: string; place: string; date: string; need: string; sources: string[] }

/** The model's news answer as data; null when a field is missing, odd or holds a link. */
export function newsItem(raw: unknown, found: readonly string[] = []): NewsItem | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const event = checkText(r.event, 15, 300, true);
  const place = checkText(r.place, 2, 80, true);
  // A date looks like a long number to checkText, so it has its own check.
  const date = typeof r.date === "string" && /^[\w ,.\-/]{4,40}$/.test(r.date) ? r.date.trim() : null;
  const need = checkText(r.need, 15, 300, true);
  if (!event || !place || !date || !need) return null;
  const own = Array.isArray(r.sources) ? r.sources.filter((u): u is string => typeof u === "string" && /^https?:\/\/[^\s]{4,280}$/.test(u)) : [];
  const sources = [...new Set([...own, ...found])].slice(0, 3);
  // No source, no news: the story must rest on something a person can check.
  return sources.length === 0 ? null : { event, place, date, need, sources };
}

/** Step 1 of a news campaign: one web-search call (Sonnet tier, up to 3 searches). Null = fall back to today's prompt. */
export async function findNews(o: WriteOptions): Promise<{ news: NewsItem | null; why: string }> {
  if (!o.model || !o.apiKey) return { news: null, why: "no model" };
  const avoid = (o.recentTitles ?? []).slice(0, 8).map((t) => `"${t.replace(/["\r\n]+/g, " ").slice(0, 90)}"`).join(", ");
  const user = `Today is ${new Date().toISOString().slice(0, 10)}. Find the need now.` +
    (avoid ? ` Earlier campaigns by this fundraiser: ${avoid}. Pick a different event and a different kind of need.` : "");
  try {
    const a = await ask({ apiKey: o.apiKey, model: o.model, system: NEWS_SYSTEM, user, maxTokens: 1_200, budget: o.budget, fetch: o.fetch, webSearch: { maxUses: 3 } });
    if (a.searchError) return { news: null, why: `search failed (${a.searchError})` };
    const news = newsItem(firstJson(a.text), a.sources ?? []);
    return news ? { news, why: "ok" } : { news: null, why: "news answer refused" };
  } catch (error) {
    if (error instanceof BudgetExceeded) throw error;
    return { news: null, why: error instanceof Error ? error.message.slice(0, 80) : "news step failed" };
  }
}

/** Texts from the task's model, or the fixed text with the reason. */
export async function writeOrg(agent: string, o: WriteOptions, random: () => number = Math.random): Promise<{ text: OrgText; source: string }> {
  const word = SEED_WORDS[Math.floor(random() * SEED_WORDS.length)]!;
  const used = ["Lantern Hill", ...(o.usedNames ?? [])].join(", ");
  const user = `Invent the charity for agent ${agent}. Seed word for the name or its place: ${word}. Do not use these names: ${used}.`;
  const taken = new Set((o.usedNames ?? []).map((n) => n.toLowerCase().replace(/ \(testnet\)$/, "")));
  return write(o, ORG_SYSTEM, user, (raw) => {
    const text = orgText(raw, agent);
    if (!text || BANNED_ORG.test(text.name) || taken.has(text.name.toLowerCase().replace(/ \(testnet\)$/, ""))) return null;
    return text;
  }, () => fallbackOrg(agent));
}

/**
 * The goal (whole euros) is chosen first and given to the model, so the story cannot name another amount.
 * With `o.news`: a current real need first (web search), then the story for a fictional local charity;
 * search failure or a refused story falls back to today's prompt, then to the fixed text.
 */
export async function writeCampaign(agent: string, goalEur: number, o: WriteOptions): Promise<{ text: CampaignText; source: string; news?: NewsItem; newsNote?: string }> {
  const plain = () => write(o, CAMPAIGN_SYSTEM, `Write the campaign for agent ${agent}. The goal is exactly €${goalEur}.` + avoidTitles(o),
    (raw) => campaignText(raw, agent, goalEur), () => fallbackCampaign(agent));
  if (!o.news || !o.model || !o.apiKey) return plain();
  const { news, why } = await findNews(o);
  if (!news) return { ...(await plain()), newsNote: `no news (${why})` };
  const user = `Write the campaign for agent ${agent}. The goal is exactly €${goalEur}.\n` +
    `The real event: ${news.event} Place: ${news.place}. Date: ${news.date}. What is needed: ${news.need}` + avoidTitles(o);
  const made = await attempt(o, NEWS_CAMPAIGN_SYSTEM, user, (raw) => campaignText(raw, agent, goalEur, true));
  if (made.value) return { text: made.value, source: `${o.model} + news`, news };
  return { ...(await plain()), newsNote: `news story refused (${made.why})` };
}

const avoidTitles = (o: WriteOptions) =>
  o.recentTitles?.length ? ` Do not repeat the subject of these earlier campaigns: ${o.recentTitles.slice(0, 8).map((t) => `"${t.replace(/["\r\n]+/g, " ").slice(0, 90)}"`).join(", ")}.` : "";

/** One model call whose answer is parsed and checked; `value` null with the reason when anything is off. */
async function attempt<T>(o: WriteOptions, system: string, user: string, parse: (raw: unknown) => T | null): Promise<{ value: T | null; why: string }> {
  try {
    const answer = await ask({ apiKey: o.apiKey!, model: o.model!, system, user, maxTokens: 700, budget: o.budget, fetch: o.fetch });
    const value = parse(firstJson(answer.text));
    return { value, why: value ? "ok" : "model answer refused" };
  } catch (error) {
    // A budget stop is not swallowed: the runner stops the run.
    if (error instanceof BudgetExceeded) throw error;
    return { value: null, why: error instanceof Error ? error.message.slice(0, 80) : "model failed" };
  }
}

async function write<T>(o: WriteOptions, system: string, user: string, parse: (raw: unknown) => T | null, fallback: () => T) {
  if (!o.model || !o.apiKey) return { text: fallback(), source: "fixed text (no model)" };
  const made = await attempt(o, system, user, parse);
  return made.value ? { text: made.value, source: o.model } : { text: fallback(), source: `fixed text (${made.why})` };
}

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** A test document drawn by the browser: a PDF (register extract) or PNG/JPEG (authorisation, cover). */
export async function draw(page: Page, kind: "pdf" | "png" | "jpeg", heading: string, lines: string[]): Promise<Buffer> {
  const doc = await page.context().newPage();
  try {
    await doc.setViewportSize({ width: 1200, height: 800 });
    await doc.setContent(
      `<html><body style="margin:0;width:1200px;height:800px;display:flex;flex-direction:column;justify-content:center;` +
        `padding:0 80px;box-sizing:border-box;font-family:sans-serif;background:${kind === "jpeg" ? "#7a1b2a" : "#ffffff"};color:${kind === "jpeg" ? "#ffffff" : "#111111"}">` +
        `<p style="font-size:22px;letter-spacing:2px">TEST DOCUMENT — CHERR.IO TESTNET</p>` +
        `<h1 style="font-size:52px;margin:12px 0">${escapeHtml(heading)}</h1>` +
        lines.map((l) => `<p style="font-size:24px;margin:6px 0">${escapeHtml(l)}</p>`).join("") +
        `</body></html>`
    );
    if (kind === "pdf") return await doc.pdf({ width: "1200px", height: "800px", printBackground: true });
    return await doc.screenshot({ type: kind, ...(kind === "jpeg" ? { quality: 85 } : {}) });
  } finally {
    await doc.close().catch(() => undefined);
  }
}

/** The run's cap on new organisations / campaigns skips this task only; the other personas go on. */
export async function withinCap(ctx: FlowContext, o: WriteOptions, meter: "organisations" | "campaigns", step: string): Promise<boolean> {
  try {
    o.budget.spend(meter);
    return true;
  } catch (error) {
    if (!(error instanceof BudgetExceeded)) throw error;
    ctx.record(step, true, `skipped — ${error.message}`, { report: false });
    return false;
  }
}

/** One annotation line, whatever the text holds. */
export const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ").replace(/::/g, ": :");

export const shown = (page: Page, text: string | RegExp, timeout = 5_000) =>
  page.getByText(text).first().waitFor({ state: "visible", timeout }).then(() => true, () => false);

/** Fundraiser: one organisation application with KYB files, unless one is already waiting or verified. */
export async function startOrganisation(ctx: FlowContext, o: WriteOptions): Promise<void> {
  const { page } = ctx.session;
  if (!(await signIn(ctx.session, ctx.member, ctx.out, ctx.record, ctx.say))) return;
  await page.goto("/en/account/organization", { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "Your organisations" }).waitFor({ timeout: 30_000 });
  const existing = page.locator("article").filter({ hasText: /Waiting for review|Verified/ });
  if ((await existing.count()) > 0) {
    const what = (await existing.first().innerText()).split("\n").slice(0, 2).join(" · ");
    ctx.record("start organisation", true, `skipped — already has one: ${what.slice(0, 160)}`, { path: "/en/account/organization" });
    return;
  }
  if (!(await withinCap(ctx, o, "organisations", "start organisation"))) return;
  const { text, source } = await writeOrg(ctx.member.name, o);
  ctx.say(`::notice title=${ctx.member.name} · texts::organisation "${oneLine(text.name)}" from ${oneLine(source)}`);

  await page.getByRole("link", { name: "Register an organisation" }).click({ timeout: 15_000 });
  await page.waitForURL("**/en/organizations/new", { timeout: 30_000 });
  await page.getByLabel("Organisation name").fill(text.name, { timeout: 30_000 });
  await page.getByLabel("Legal name").fill(`${text.name.replace(/ \(testnet\)$/, "")} Association (testnet)`);
  await page.getByRole("combobox", { name: "Country" }).fill(COUNTRY.search);
  await page.getByRole("option", { name: COUNTRY.option, exact: true }).click();
  await page.getByRole("combobox", { name: "Official register" }).click();
  await page.getByRole("option", { name: "Not in any of these registers" }).click();
  await page.getByLabel("Short description").fill(text.description);
  await page.getByLabel(CAUSE_LABELS[text.cause], { exact: true }).check();
  // Payouts go to the fundraiser's own wallet, which sends them back to the treasury.
  await page.getByLabel("Payout address").fill(ctx.member.address);

  const who = [`Organisation: ${text.name}`, `Applicant wallet: ${ctx.member.address}`];
  await page.getByLabel("Extract from the official register (required)")
    .setInputFiles({ name: "register-extract.pdf", mimeType: "application/pdf", buffer: await draw(page, "pdf", "Register extract", who) });
  await page.getByLabel("Proof that you may represent the organisation (required)")
    .setInputFiles({ name: "authorisation.png", mimeType: "image/png", buffer: await draw(page, "png", "Authorisation", who) });
  await page.getByText(/^Uploaded — \d+ KB$/).nth(1).waitFor({ timeout: 60_000 });
  await shot(page, ctx.out, `${ctx.member.name}-03-organisation-form`);

  await page.getByRole("button", { name: "Submit for review" }).click();
  await page.waitForURL("**/en/account/organization", { timeout: 60_000 });
  const waiting = await page.locator("article").filter({ hasText: text.name }).filter({ hasText: "Waiting for review" })
    .waitFor({ timeout: 30_000 }).then(() => true, () => false);
  await shot(page, ctx.out, `${ctx.member.name}-04-organisation-submitted`);
  ctx.record("organisation submitted", waiting, waiting ? `"${text.name}" is waiting for review` : `"${text.name}" not shown as waiting for review`,
    { path: "/en/account/organization" });
}

/** A photo from FLUX.2 [pro] when the run has a fal key; otherwise, or when fal fails, the drawn test cover. */
export async function coverFor(page: Page, agent: string, text: CampaignText, o: WriteOptions): Promise<{ jpeg: Buffer; source: string }> {
  const drawn = async (why: string) => ({
    jpeg: await draw(page, "jpeg", text.title, [`A campaign of a testnet agent (${agent})`]),
    source: `drawn test cover (${why})`,
  });
  const make = o.cover ?? (o.falKey ? (scene: string) => makeCover({ apiKey: o.falKey!, scene }) : undefined);
  if (!make) return drawn("no FAL_KEY");
  try {
    return { jpeg: await make(text.scene), source: `${FAL_MODEL} photo: ${text.scene.slice(0, 120)}` };
  } catch (error) {
    return drawn(error instanceof Error ? error.message.slice(0, 100) : "photo failed");
  }
}

/** Fundraiser: with a verified organisation and nothing in flight, one campaign draft → cover → submit. */
export async function startCampaign(ctx: FlowContext, o: WriteOptions, random: () => number = Math.random): Promise<void> {
  const { page } = ctx.session;
  if (!(await signIn(ctx.session, ctx.member, ctx.out, ctx.record, ctx.say))) return;
  await page.goto("/en/account/campaigns", { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "Your campaigns" }).waitFor({ timeout: 30_000 });
  if (await shown(page, "Only a verified organisation can start a campaign.", 3_000)) {
    ctx.record("start campaign", true, "skipped — the organisation is not verified yet (waits for review)", { path: "/en/account/campaigns" });
    return;
  }
  const waiting = page.locator(".ch-chip").filter({ hasText: /Waiting for review/ });
  if ((await waiting.count()) > 0) {
    ctx.record("start campaign", true, `skipped — ${await waiting.count()} campaign(s) waiting for review`, { path: "/en/account/campaigns" });
    return;
  }
  // A draft left by an earlier run (a submit that did not go through, run 45994270731) is finished,
  // not skipped forever. No new text, no new campaign: the cap is not spent.
  const draft = page.locator("article").filter({ has: page.locator(".ch-chip").filter({ hasText: /Draft/ }) }).first();
  if ((await draft.count()) > 0) {
    await draft.getByRole("link").first().click({ timeout: 15_000 });
    await page.waitForURL(/\/en\/account\/campaigns\/[0-9a-f-]{36}$/, { timeout: 30_000 });
    const path = new URL(page.url()).pathname;
    const title = (await page.getByLabel("Title").inputValue({ timeout: 30_000 })).trim();
    if ((await page.getByRole("img", { name: "Cover image of the campaign" }).count()) === 0) {
      const cover = await coverFor(page, ctx.member.name, { ...fallbackCampaign(ctx.member.name), title, scene: `a small charity project: ${title}` }, o);
      ctx.say(`::notice title=${ctx.member.name} · cover::${oneLine(cover.source)}`);
      await page.getByLabel("Cover image").setInputFiles({ name: "cover.jpg", mimeType: "image/jpeg", buffer: cover.jpeg });
      await page.getByRole("img", { name: "Cover image of the campaign" }).waitFor({ timeout: 60_000 });
    }
    const result = await submitDraft(page);
    await shot(page, ctx.out, `${ctx.member.name}-04-campaign-submitted`);
    if (result.atLimit) ctx.record("start campaign", true, `skipped — "${title}" stays a draft: ${result.detail}`, { path, report: false });
    else ctx.record("campaign submitted", result.ok, result.ok ? `"${title}" (an earlier draft) — waiting for review` : `"${title}" (an earlier draft): ${result.detail}`, { path });
    return;
  }
  if (!(await withinCap(ctx, o, "campaigns", "start campaign"))) return;
  // EUR is preselected (ADR-060). Small goals (100–300) so the crew can reach them; chosen before the text.
  const goal = 100 + Math.floor(random() * 3) * 100;
  // Titles already on the page: the news step is asked for a different event. Best effort only.
  const recentTitles = await page.locator("article").allInnerTexts()
    .then((all) => all.map((t) => t.split("\n")[0]!.trim()).filter((t) => t.length > 5).slice(0, 8), () => []);
  const { text, source, news, newsNote } = await writeCampaign(ctx.member.name, goal, { ...o, recentTitles });
  ctx.say(`::notice title=${ctx.member.name} · texts::campaign "${oneLine(text.title)}" from ${oneLine(source)}`);
  // Sources go to the run log only, never to the campaign page.
  if (news) ctx.say(`::notice title=${ctx.member.name} · news::${oneLine(news.event)} (${oneLine(news.place)}, ${oneLine(news.date)}) — ${oneLine(news.sources[0]!)}`);
  else if (newsNote) ctx.say(`::notice title=${ctx.member.name} · news::${oneLine(newsNote)}`);

  await page.getByRole("link", { name: "Start a campaign" }).click({ timeout: 15_000 });
  await page.waitForURL("**/en/account/campaigns/new", { timeout: 30_000 });
  await page.getByLabel("Title").fill(text.title, { timeout: 30_000 });
  await page.getByLabel("Story").fill(text.story);
  await page.getByRole("combobox", { name: "Cause" }).click();
  await page.getByRole("option", { name: CAUSE_LABELS[text.cause], exact: true }).click();
  await page.getByRole("combobox", { name: "Country" }).fill(COUNTRY.search);
  await page.getByRole("option", { name: COUNTRY.option, exact: true }).click();
  await page.getByLabel("Goal", { exact: true }).fill(String(goal));
  await page.getByLabel("Duration").fill("21");
  await page.getByRole("button", { name: "Save draft" }).click();
  await page.waitForURL(/\/en\/account\/campaigns\/[0-9a-f-]{36}$/, { timeout: 60_000 });
  const path = new URL(page.url()).pathname;

  const cover = await coverFor(page, ctx.member.name, text, o);
  ctx.say(`::notice title=${ctx.member.name} · cover::${oneLine(cover.source)}`);
  await page.getByLabel("Cover image").setInputFiles({ name: "cover.jpg", mimeType: "image/jpeg", buffer: cover.jpeg });
  await page.getByRole("img", { name: "Cover image of the campaign" }).waitFor({ timeout: 60_000 });
  await shot(page, ctx.out, `${ctx.member.name}-03-campaign-draft`);
  const result = await submitDraft(page);
  await shot(page, ctx.out, `${ctx.member.name}-04-campaign-submitted`);
  if (result.atLimit) {
    ctx.record("start campaign", true, `skipped — "${text.title}" stays a draft: ${result.detail}`, { path, report: false });
    return;
  }
  ctx.record("campaign submitted", result.ok, result.ok ? `"${text.title}", goal €${goal}, 21 days — waiting for review` : `"${text.title}": ${result.detail}`, { path });
}

/**
 * "Submit for review" on the draft page. Not in review → the form's own error line (scoped to the
 * form: Next.js keeps a route announcer with role=alert on every page) and the fields it marks.
 */
/** The app's own limit (MAX_ACTIVE_CAMPAIGNS_PER_ORG = 5, `too_many_active`): a rule working, not a failure. */
const AT_LIMIT = "campaigns in review or running";

export async function submitDraft(page: Page): Promise<{ ok: boolean; detail: string; atLimit?: boolean }> {
  await page.getByRole("button", { name: "Submit for review" }).click();
  if (await shown(page, "Our team is checking your campaign. You cannot change it now.", 30_000)) return { ok: true, detail: "" };
  const alert = page.locator('form p[role="alert"]');
  const said = (await alert.count()) > 0 ? ((await alert.first().innerText().catch(() => "")) ?? "").trim() : "";
  const fields = await page.locator('form [aria-invalid="true"]').evaluateAll((els) =>
    els.map((el) => el.getAttribute("aria-label") ?? el.id ?? "").filter(Boolean).slice(0, 5));
  if (said.includes(AT_LIMIT)) return { ok: true, atLimit: true, detail: oneLine(said).slice(0, 200) };
  return {
    ok: false,
    detail: `not shown as in review; the form says "${oneLine(said).slice(0, 200) || "nothing"}"` + (fields.length ? `; marked fields: ${fields.join(", ")}` : ""),
  };
}
