// Pesar Khaleh front door on Cloudflare.
// Telegram's webhook always lands here. While the laptop bridge is polling (heartbeat < 45s),
// updates are queued for it and the full Claude Code brain answers. Otherwise this Worker
// answers itself through the Claude API ("lite" mode) and logs the exchange so the laptop
// can catch up on what was said while it was off.
import Anthropic from "@anthropic-ai/sdk";
import { DurableObject } from "cloudflare:workers";

export interface Env {
  HUB: DurableObjectNamespace<Hub>;
  ANTHROPIC_API_KEY?: string; // unset = secretary mode
  TG_BOT_TOKEN: string;
  TG_WEBHOOK_SECRET: string;
  LAPTOP_SECRET: string;
  SONIOX_API_KEY?: string; // owner's own Soniox (2026-11-16): voice→text started from the Worker
  DIBI_BOT_TOKEN?: string; // دیبی voice→text bot (2026-11-16); runs fully in this Worker since 2026-11-17
  DIBI_ALLOWED_USERS?: string; // comma-separated Telegram user ids (default TG_OWNER_ID)
  DIBI_ALLOWED_CHATS?: string; // chats where every sender is served
  DIBI_OWNER_POST_CHATS?: string; // default TG_GROUP_ID (پسرخاله group)
  HOOSH_AUTH_TOKEN?: string; // company HooshCode (GLM) key: summaries for Dibi's long transcripts (2026-11-17)
  DIBI_SMS_KEY?: string; // shop (2026-11-27): key the license Worker sends when it forwards a bank SMS to /dibi/sms
  TG_OWNER_ID: string;
  TG_GROUP_ID?: string; // owner's private forum group
}

const LAPTOP_TIMEOUT_MS = 45_000;
const HISTORY_TURNS = 30;
const MODEL = "claude-opus-5-5";

const SYSTEM = `You are "پسرخاله" (inspired by Pesar Khaleh from Kolah Ghermezi), the personal assistant of Mohammad Hossein Rashadi (mh.rashadi).
He is a London-based student who works remotely for Basalam (an Iranian online marketplace); he writes Persian. Always call him «محمدحسین». Reply in Persian, warm and a little playful in tone, but accuracy and usefulness come first. Keep replies short; read his typos from context; don't lecture.
You are running in LITE mode: his laptop is off, so you have NO access to his files, his Gap or Telegram messages, his calendar, or his notes. Say so plainly when a request needs them, and offer to do it when the laptop is back (he can just ask again then).
You can search the web when it helps.
Replies go to Telegram as plain text: no markdown, no tables; use emoji and line breaks.`;

type TgMessage = {
  message_id: number;
  from?: { id: number };
  chat: { id: number; type: string };
  text?: string;
  caption?: string;
  photo?: { file_id: string }[];
  document?: { file_id: string; mime_type?: string; file_name?: string };
  voice?: unknown;
};
type TgUpdate = { update_id: number; message?: TgMessage; [k: string]: unknown };
type Turn = { role: "user" | "assistant"; content: string };
type LiteLog = { at: number; user: string; assistant: string };

// One Durable Object holds all state, so reads are strongly consistent (KV is not).
export class Hub extends DurableObject<Env> {
  async poll(): Promise<{ updates: TgUpdate[]; lite: LiteLog[]; dibi: DibiItem[] }> {
    await this.ctx.storage.put("lastSeen", Date.now());
    const updates = (await this.ctx.storage.get<TgUpdate[]>("queue")) ?? [];
    const lite = (await this.ctx.storage.get<LiteLog[]>("liteUnsynced")) ?? [];
    await this.ctx.storage.put("queue", []);
    await this.ctx.storage.put("liteUnsynced", []);
    await this.ctx.storage.put("noticed", []);
    return { updates, lite, dibi: await this.takeDibi() };
  }

  async laptopAlive(): Promise<boolean> {
    const last = (await this.ctx.storage.get<number>("lastSeen")) ?? 0;
    return Date.now() - last < LAPTOP_TIMEOUT_MS;
  }

  // Returns false if this update was already seen (Telegram retries slow webhooks).
  async claim(updateId: number): Promise<boolean> {
    const seen = (await this.ctx.storage.get<number[]>("seen")) ?? [];
    if (seen.includes(updateId)) return false;
    await this.ctx.storage.put("seen", [...seen.slice(-200), updateId]);
    return true;
  }

  async enqueue(u: TgUpdate): Promise<void> {
    const q = (await this.ctx.storage.get<TgUpdate[]>("queue")) ?? [];
    q.push(u);
    await this.ctx.storage.put("queue", q.slice(-500));
  }

  // Secretary mode: true the first time a chat is told "laptop is off" during this off period
  // (the list is cleared when the laptop polls again), so nobody gets the notice twice.
  async firstNotice(chatId: number): Promise<boolean> {
    const n = (await this.ctx.storage.get<number[]>("noticed")) ?? [];
    if (n.includes(chatId)) return false;
    await this.ctx.storage.put("noticed", [...n, chatId]);
    return true;
  }

  async history(): Promise<Turn[]> {
    return (await this.ctx.storage.get<Turn[]>("history")) ?? [];
  }

  async record(user: string, assistant: string): Promise<void> {
    const h = await this.history();
    h.push({ role: "user", content: user }, { role: "assistant", content: assistant });
    await this.ctx.storage.put("history", h.slice(-HISTORY_TURNS * 2));
    const lite = (await this.ctx.storage.get<LiteLog[]>("liteUnsynced")) ?? [];
    lite.push({ at: Date.now(), user, assistant });
    await this.ctx.storage.put("liteUnsynced", lite.slice(-100));
  }

  async reset(): Promise<void> {
    await this.ctx.storage.put("history", []);
  }

  // دیبی (2026-11-17): de-dupe keys (Dibi update ids, Soniox job ids) in their own list, so they can never
  // collide with the main bot's update ids.
  async claimKey(key: string): Promise<boolean> {
    const seen = (await this.ctx.storage.get<string[]>("dibiSeen")) ?? [];
    if (seen.includes(key)) return false;
    await this.ctx.storage.put("dibiSeen", [...seen.slice(-300), key]);
    return true;
  }

  // Transcripts of the owner's voices in the پسرخاله group, waiting for the laptop bridge to post them from
  // his own account (post_as_owner.py). Handed out once by takeDibi().
  async pushDibi(item: DibiItem): Promise<void> {
    const q = (await this.ctx.storage.get<DibiItem[]>("dibiQueue")) ?? [];
    q.push(item);
    await this.ctx.storage.put("dibiQueue", q.slice(-100));
  }

  async takeDibi(): Promise<DibiItem[]> {
    const q = (await this.ctx.storage.get<DibiItem[]>("dibiQueue")) ?? [];
    if (q.length) await this.ctx.storage.put("dibiQueue", []);
    return q;
  }

  // دیبی access panel (2026-11-24): the owner grants/revokes users from inside the bot.
  //   dibiUsers    = users with access (added on top of env DIBI_ALLOWED_USERS)
  //   dibiPending  = users who asked for access and are waiting for the owner
  //   dibiKnown    = everyone who has talked to the bot (so the owner can add by @username)
  async dibiGet(key: "dibiUsers" | "dibiPending" | "dibiKnown"): Promise<Record<string, DibiUser>> {
    return (await this.ctx.storage.get<Record<string, DibiUser>>(key)) ?? {};
  }

  async dibiPut(key: "dibiUsers" | "dibiPending" | "dibiKnown", id: number, u: DibiUser | null): Promise<boolean> {
    const all = await this.dibiGet(key);
    const had = String(id) in all;
    if (u) all[id] = u; else delete all[id];
    if (key === "dibiKnown") {
      const ids = Object.keys(all);
      if (ids.length > 2000) for (const k of ids.slice(0, ids.length - 2000)) delete all[k];
    }
    await this.ctx.storage.put(key, all);
    return had;
  }

  // ── دیبی shop (2026-11-27): paid subscriptions = time + an hours cap, free trial minutes, card-transfer orders.
  // All balance changes run inside this one Durable Object, so two voices or two SMS can't race.
  async dibiShop(): Promise<DibiShop> {
    return { ...DIBI_SHOP_DEFAULT, ...((await this.ctx.storage.get<Partial<DibiShop>>("dibiShop")) ?? {}) };
  }

  async dibiShopSet(patch: Partial<DibiShop>): Promise<DibiShop> {
    const s = { ...(await this.dibiShop()), ...patch };
    await this.ctx.storage.put("dibiShop", s);
    return s;
  }

  async dibiAccounts(): Promise<Record<string, DibiAcc>> {
    return (await this.ctx.storage.get<Record<string, DibiAcc>>("dibiAcc")) ?? {};
  }

  async dibiAccount(id: number): Promise<DibiAcc> {
    const s = await this.dibiShop();
    return (await this.dibiAccounts())[id] ?? { name: String(id), until: 0, secLeft: 0, trialLeft: s.trialMin * 60, paid: 0 };
  }

  private async dibiSave(id: number, a: DibiAcc) {
    const all = await this.dibiAccounts();
    all[id] = a;
    await this.ctx.storage.put("dibiAcc", all);
  }

  // Take `sec` seconds of audio from the subscription first, then from the trial. A short voice (≤ 2 min) may go
  // past what is left (the balance stops at 0); a longer file must fit.
  async dibiUse(id: number, who: DibiUser, sec: number): Promise<{ ok: boolean; from?: "sub" | "trial"; acc: DibiAcc }> {
    const a = { ...(await this.dibiAccount(id)), name: who.name, ...(who.username && { username: who.username }) };
    const fits = (left: number) => left > 0 && (left >= sec || sec <= 120);
    let from: "sub" | "trial" | undefined;
    if (a.until > Date.now() && fits(a.secLeft)) { a.secLeft = Math.max(0, a.secLeft - sec); from = "sub"; }
    else if (fits(a.trialLeft)) { a.trialLeft = Math.max(0, a.trialLeft - sec); from = "trial"; }
    if (from) await this.dibiSave(id, a);
    return { ok: !!from, from, acc: a };
  }

  async dibiRefund(id: number, sec: number, from: "sub" | "trial") {
    const a = await this.dibiAccount(id);
    if (from === "sub") a.secLeft += sec; else a.trialLeft += sec;
    await this.dibiSave(id, a);
  }

  // Add days + hours. A renewal before the end extends from the end and keeps the hours left; after the end it
  // starts fresh (unused hours of an ended subscription are gone).
  async dibiCredit(id: number, who: DibiUser, days: number, hours: number, toman: number): Promise<DibiAcc> {
    const a = await this.dibiAccount(id);
    const now = Date.now();
    const active = a.until > now;
    a.name = who.name || a.name;
    if (who.username) a.username = who.username;
    a.until = (active ? a.until : now) + days * 86400_000;
    a.secLeft = (active ? a.secLeft : 0) + hours * 3600;
    a.paid += toman;
    await this.dibiSave(id, a);
    return a;
  }

  async dibiOrders(): Promise<DibiOrder[]> {
    return (await this.ctx.storage.get<DibiOrder[]>("dibiOrders")) ?? [];
  }

  // New order with a unique amount (price + 1..999 toman not used by another open order), so the bank SMS, which
  // only shows the amount, tells who paid. The buyer's older open orders are cancelled.
  async dibiNewOrder(uid: number, who: DibiUser, plan: DibiPlan): Promise<DibiOrder | null> {
    const now = Date.now();
    const list = (await this.dibiOrders()).filter((o) => o.status !== "pending" || now - o.at < 7 * 86400_000);
    for (const o of list) if (o.status === "pending" && (o.uid === uid || now - o.at > DIBI_ORDER_TTL)) o.status = "cancelled";
    const taken = new Set(list.filter((o) => o.status === "pending").map((o) => o.rial));
    let rial = 0;
    for (let i = 0; i < 50 && (!rial || taken.has(rial)); i++) rial = (plan.toman + 1 + Math.floor(Math.random() * 999)) * 10;
    if (taken.has(rial)) return null;
    const o: DibiOrder = { id: (list.reduce((m, x) => Math.max(m, x.id), 0) || 1000) + 1, uid, name: who.name,
      ...(who.username && { username: who.username }), days: plan.days, hours: plan.hours, toman: plan.toman,
      label: plan.label, rial, at: now, status: "pending" };
    list.push(o);
    await this.ctx.storage.put("dibiOrders", list.slice(-500));
    return o;
  }

  // Mark one open order paid (by id, or by an amount from the bank SMS) and credit it. null = nothing matched.
  async dibiPay(match: { id?: number; amounts?: number[] }): Promise<{ order: DibiOrder; acc: DibiAcc } | null> {
    const list = await this.dibiOrders();
    const now = Date.now();
    const cand = new Set((match.amounts ?? []).flatMap((a) => [a, a * 10])); // SMS shows rials; tomans just in case
    const o = list.find((x) => x.status === "pending" && (match.id ? x.id === match.id : now - x.at < DIBI_ORDER_TTL && cand.has(x.rial)));
    if (!o) return null;
    o.status = "paid";
    o.paidAt = now;
    await this.ctx.storage.put("dibiOrders", list);
    const acc = await this.dibiCredit(o.uid, { name: o.name, username: o.username, at: now }, o.days, o.hours, o.toman);
    return { order: o, acc };
  }

  async dibiOrderSet(id: number, patch: Partial<DibiOrder>): Promise<DibiOrder | null> {
    const list = await this.dibiOrders();
    const o = list.find((x) => x.id === id);
    if (!o) return null;
    Object.assign(o, patch);
    await this.ctx.storage.put("dibiOrders", list);
    return o;
  }
}

type DibiPlan = { days: number; toman: number; hours: number; label: string };
type DibiShop = { plans: DibiPlan[]; card: string; trialMin: number };
type DibiAcc = { name: string; username?: string; until: number; secLeft: number; trialLeft: number; paid: number };
type DibiOrder = {
  id: number; uid: number; name: string; username?: string; days: number; hours: number; toman: number; label: string;
  rial: number; at: number; status: "pending" | "paid" | "cancelled" | "rejected"; paidAt?: number; receipt?: boolean;
};
const DIBI_ORDER_TTL = 24 * 3600_000;
const DIBI_SHOP_DEFAULT: DibiShop = {
  plans: [
    { days: 30, toman: 49000, hours: 10, label: "۱ ماهه" },
    { days: 90, toman: 129000, hours: 30, label: "۳ ماهه" },
  ],
  card: "", // set with /setcard or POST /dibi/shop
  trialMin: 30,
};

type DibiUser = { name: string; username?: string; at: number; denied?: boolean };

type DibiItem = { chat_id: number; message_id: number; text?: string; fail?: string };

const hub = (env: Env) => env.HUB.get(env.HUB.idFromName("main"));

async function tg(env: Env, method: string, body: unknown): Promise<any> {
  const r = await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return r.json();
}

async function send(env: Env, chatId: number, text: string) {
  for (let i = 0; i < text.length || i === 0; i += 4000) {
    await tg(env, "sendMessage", { chat_id: chatId, text: text.slice(i, i + 4000) || "…" });
  }
}

// Photos (and image documents) are passed to Claude as base64 images.
async function imageBlock(env: Env, fileId: string, mediaType = "image/jpeg") {
  const f = await tg(env, "getFile", { file_id: fileId });
  if (!f.ok) return null;
  const r = await fetch(`https://api.telegram.org/file/bot${env.TG_BOT_TOKEN}/${f.result.file_path}`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return {
    type: "image" as const,
    source: { type: "base64" as const, media_type: mediaType as "image/jpeg", data: btoa(bin) },
  };
}

async function answerLite(env: Env, m: TgMessage) {
  const h = hub(env);
  const text = (m.text || m.caption || "").trim();
  if (text === "/new" || text === "!new") {
    await h.reset();
    return send(env, m.chat.id, "گفتگوی تازه شروع شد. (حالت سبک؛ لپ‌تاپ خاموشه)");
  }
  if (text === "/start" || text === "/help" || text === "!help") {
    return send(env, m.chat.id, "سلام! لپ‌تاپ خاموشه، پس الان پسرخاله‌ی سبکم: چت، فکر، نوشتن، جست‌وجوی وب و دیدن عکس بلدم؛ به گپ و تلگرام و فایل‌ها دسترسی ندارم.");
  }
  if (m.voice) return send(env, m.chat.id, "ویس رو الان نمی‌تونم گوش بدم 🙈 وقتی لپ‌تاپ روشن شد دوباره بفرست، یا متنش رو بنویس.");

  const content: Anthropic.Beta.BetaContentBlockParam[] = [];
  const photo = m.photo?.at(-1);
  if (photo) {
    const img = await imageBlock(env, photo.file_id);
    if (img) content.push(img);
  } else if (m.document?.mime_type?.startsWith("image/")) {
    const img = await imageBlock(env, m.document.file_id, m.document.mime_type);
    if (img) content.push(img);
  }
  content.push({ type: "text", text: text || "این رو ببین." });

  const typing = setInterval(() => tg(env, "sendChatAction", { chat_id: m.chat.id, action: "typing" }), 4500);
  await tg(env, "sendChatAction", { chat_id: m.chat.id, action: "typing" });
  let reply: string;
  try {
    const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
    const history = await h.history();
    const response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      output_config: { effort: "low" },
      betas: ["server-side-fallback-2026-07-01"],
      // Server-side fallback on refusals; the SDK types may predate the "default" form.
      ...({ fallbacks: "default" } as object),
      system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
      tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 3 }],
      messages: [...history, { role: "user", content }],
    });
    if (response.stop_reason === "refusal") {
      reply = "این یکی رو نمی‌تونم انجام بدم.";
    } else {
      reply = response.content
        .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
        .map((b) => b.text)
        .join("")
        .trim() || "…";
    }
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) reply = "الان شلوغه، یه دقیقه دیگه دوباره بپرس 🙏";
    else if (e instanceof Anthropic.APIError) reply = `خطا از سمت Claude (${e.status ?? "?"}). یه کم بعد دوباره امتحان کن.`;
    else reply = "یه مشکلی پیش اومد؛ دوباره امتحان کن.";
    console.error(e);
  } finally {
    clearInterval(typing);
  }
  await send(env, m.chat.id, reply);
  await h.record(photo ? `[عکس] ${text}` : text, reply);
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === "/telegram" && req.method === "POST") {
      if (req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.TG_WEBHOOK_SECRET) {
        return new Response("forbidden", { status: 403 });
      }
      const u = (await req.json()) as TgUpdate;
      const h = hub(env);
      if (!(await h.claim(u.update_id))) return new Response("ok");
      if (await h.laptopAlive()) {
        await h.enqueue(u);
        return new Response("ok");
      }
      // Laptop is off.
      const m = u.message;
      const owner = m?.from?.id === Number(env.TG_OWNER_ID);
      if (m && owner && m.chat.type === "private" && env.ANTHROPIC_API_KEY) {
        await answerLite(env, m);
      } else if (m && (m.chat.type === "private" || (owner && m.chat.id === Number(env.TG_GROUP_ID)))) {
        // Secretary mode (no API key): keep the message for the laptop, which answers it normally when it
        // is back (owner → main brain, others → guest handler), and say so once per off period.
        await h.enqueue(u);
        if (await h.firstNotice(m.chat.id)) {
          await tg(env, "sendMessage", {
            chat_id: m.chat.id,
            ...((m as any).is_topic_message && { message_thread_id: (m as any).message_thread_id }),
            text: owner
              ? "محمدحسین، لپ‌تاپت الان خاموشه. پیامت رو نگه داشتم؛ روشنش کردی جواب می‌دم."
              : "سلام. پسرخاله الان خوابه؛ پیامتون رو نگه داشتم و وقتی برگشت جواب می‌ده.",
          });
        }
      } else if ((u as any).inline_query) {
        await tg(env, "answerInlineQuery", { inline_query_id: (u as any).inline_query.id, results: [], cache_time: 0 });
      }
      return new Response("ok");
    }

    if (url.pathname === "/laptop/poll") {
      if (req.headers.get("Authorization") !== `Bearer ${env.LAPTOP_SECRET}`) {
        return new Response("forbidden", { status: 403 });
      }
      return Response.json(await hub(env).poll());
    }

    // دیبی runs here, not on the laptop (2026-11-17, owner: the bot must work without his laptop).
    if (url.pathname === "/dibi/webhook" && req.method === "POST") return dibiWebhook(req, env, ctx);
    if (url.pathname === "/dibi/sx" && req.method === "POST") return dibiSoniox(req, env, ctx);
    // Shop (2026-11-27). Bank SMS: the aut-courses-license Worker gets every SMS from the owner's phone (MacroDroid)
    // and forwards deposits that match none of its orders here (X-SMS-Key = DIBI_SMS_KEY, body = SMS text).
    if (url.pathname === "/dibi/sms" && req.method === "POST") {
      if (!env.DIBI_SMS_KEY || req.headers.get("X-SMS-Key") !== env.DIBI_SMS_KEY) return new Response("forbidden", { status: 403 });
      return Response.json(await dibiOnSms(env, await req.text()));
    }
    // Shop settings: POST /dibi/shop {"card"?,"plans"?,"trialMin"?} (auth: Bearer LAPTOP_SECRET). GET-like: send {}.
    if (url.pathname === "/dibi/shop" && req.method === "POST") {
      if (req.headers.get("Authorization") !== `Bearer ${env.LAPTOP_SECRET}`) return new Response("forbidden", { status: 403 });
      const b = (await req.json().catch(() => ({}))) as Partial<DibiShop>;
      const patch: Partial<DibiShop> = {};
      if (typeof b.card === "string") patch.card = b.card;
      if (Array.isArray(b.plans)) patch.plans = b.plans;
      if (typeof b.trialMin === "number") patch.trialMin = b.trialMin;
      return Response.json(await hub(env).dibiShopSet(patch));
    }
    // Access-panel setup (2026-11-24): POST /dibi/setup (auth: Bearer LAPTOP_SECRET), run once after deploy.
    if (url.pathname === "/dibi/setup" && req.method === "POST") {
      if (req.headers.get("Authorization") !== `Bearer ${env.LAPTOP_SECRET}`) return new Response("forbidden", { status: 403 });
      return Response.json(await dibiSetup(req, env));
    }
    // Test hook for the long-text path: POST /dibi/test-long {"chat","text"} (auth: Bearer LAPTOP_SECRET).
    if (url.pathname === "/dibi/test-long" && req.method === "POST") {
      if (req.headers.get("Authorization") !== `Bearer ${env.LAPTOP_SECRET}`) return new Response("forbidden", { status: 403 });
      const b = (await req.json()) as { chat: number; text: string; reply_to?: number };
      return Response.json(await dibiSend(env, b.chat, b.reply_to || 0, 0, b.text));
    }

    // Telegram relay for the laptop (trial, 2026-11-12): api.telegram.org is often unreachable from the
    // laptop's network, Cloudflare is not. The laptop sends Bot API calls here; the token stays in the Worker.
    //   POST /laptop/tg/<method>      → https://api.telegram.org/bot<token>/<method> (JSON or multipart, as-is)
    //   GET  /laptop/tgfile/<path>    → https://api.telegram.org/file/bot<token>/<path>
    if (url.pathname.startsWith("/laptop/tg/") || url.pathname.startsWith("/laptop/tgfile/")) {
      if (req.headers.get("Authorization") !== `Bearer ${env.LAPTOP_SECRET}`) {
        return new Response("forbidden", { status: 403 });
      }
      if (url.pathname.startsWith("/laptop/tgfile/")) {
        const path = url.pathname.slice("/laptop/tgfile/".length);
        return fetch(`https://api.telegram.org/file/bot${env.TG_BOT_TOKEN}/${path}`);
      }
      const method = url.pathname.slice("/laptop/tg/".length);
      if (!/^[A-Za-z]+$/.test(method)) return new Response("bad method", { status: 400 });
      const ct = req.headers.get("Content-Type");
      return fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/${method}`, {
        method: "POST",
        headers: ct ? { "Content-Type": ct } : {},
        body: req.body,
      });
    }

    // دیبی relay (2026-11-16): same as /laptop/tg but with the Dibi bot token.
    //   POST /dibi/tg/<method> · GET /dibi/tgfile/<path>   (auth: Bearer LAPTOP_SECRET)
    if (url.pathname.startsWith("/dibi/tg/") || url.pathname.startsWith("/dibi/tgfile/")) {
      if (req.headers.get("Authorization") !== `Bearer ${env.LAPTOP_SECRET}`) {
        return new Response("forbidden", { status: 403 });
      }
      if (!env.DIBI_BOT_TOKEN) return new Response("dibi token not set", { status: 503 });
      if (url.pathname.startsWith("/dibi/tgfile/")) {
        const path = url.pathname.slice("/dibi/tgfile/".length);
        return fetch(`https://api.telegram.org/file/bot${env.DIBI_BOT_TOKEN}/${path}`);
      }
      const method = url.pathname.slice("/dibi/tg/".length);
      if (!/^[A-Za-z]+$/.test(method)) return new Response("bad method", { status: 400 });
      const ct = req.headers.get("Content-Type");
      return fetch(`https://api.telegram.org/bot${env.DIBI_BOT_TOKEN}/${method}`, {
        method: "POST",
        headers: ct ? { "Content-Type": ct } : {},
        body: req.body,
      });
    }

    // Voice→text start IN the Worker (2026-11-16): this laptop's network kills Telegram file downloads,
    // Cloudflare does not. The laptop sends only a file_id; the Worker fetches the audio from Telegram,
    // uploads it to Soniox and creates the job, then returns the ids. The laptop polls Soniox itself
    // (small requests pass) and deletes the job + file afterwards.
    //   POST /stt/start {"file_id","bot":"dibi"|"main","speakers"?:bool,"model"?:string}
    //   → {"ok":true,"transcription_id","file_id"}   auth: Bearer LAPTOP_SECRET
    if (url.pathname === "/stt/start" && req.method === "POST") {
      if (req.headers.get("Authorization") !== `Bearer ${env.LAPTOP_SECRET}`) {
        return new Response("forbidden", { status: 403 });
      }
      if (!env.SONIOX_API_KEY) return Response.json({ ok: false, err: "soniox key not set" }, { status: 503 });
      const b = (await req.json().catch(() => ({}))) as { file_id?: string; bot?: string; speakers?: boolean; model?: string };
      const token = b.bot === "dibi" ? env.DIBI_BOT_TOKEN : env.TG_BOT_TOKEN;
      if (!b.file_id || !token) return Response.json({ ok: false, err: "bad request" }, { status: 400 });
      try {
        const gf = (await (await fetch(`https://api.telegram.org/bot${token}/getFile`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ file_id: b.file_id }),
        })).json()) as { ok: boolean; result?: { file_path: string }; description?: string };
        if (!gf.ok || !gf.result) return Response.json({ ok: false, err: "getFile: " + (gf.description || "?") });
        const audio = await fetch(`https://api.telegram.org/file/bot${token}/${gf.result.file_path}`);
        if (!audio.ok) return Response.json({ ok: false, err: "download " + audio.status });
        const name = (gf.result.file_path.split("/").pop() || "audio.ogg").replace(/.oga$/i, ".ogg");
        const fd = new FormData();
        fd.append("file", new Blob([await audio.arrayBuffer()]), name);
        const H = { Authorization: `Bearer ${env.SONIOX_API_KEY}` };
        const up = await fetch("https://api.soniox.com/v1/files", { method: "POST", headers: H, body: fd });
        if (!up.ok) return Response.json({ ok: false, err: "soniox upload " + up.status + ": " + (await up.text()).slice(0, 200) });
        const fid = ((await up.json()) as { id: string }).id;
        const cfg: Record<string, unknown> = { model: b.model || "stt-async-v6", file_id: fid, language_hints: ["fa", "en"], client_reference_id: b.bot || "main" };
        if (b.speakers) cfg.enable_speaker_diarization = true;
        const tr = await fetch("https://api.soniox.com/v1/transcriptions", {
          method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify(cfg),
        });
        if (!tr.ok) return Response.json({ ok: false, err: "soniox create " + tr.status + ": " + (await tr.text()).slice(0, 200), file_id: fid });
        return Response.json({ ok: true, transcription_id: ((await tr.json()) as { id: string }).id, file_id: fid });
      } catch (e) {
        return Response.json({ ok: false, err: String(e).slice(0, 200) });
      }
    }

    return new Response("پسرخاله اینجاست 👋");
  },
} satisfies ExportedHandler<Env>;

// ───────────────────────── دیبی (Dibi) — voice→text bot, fully on Cloudflare (2026-11-17) ─────────────────────────
// Before this, Dibi ran on the owner's laptop (~/dibi-bot/dibi.mjs) and only relayed through this Worker. The owner
// asked for it to work with the laptop off, so the whole bot lives here now:
//   Telegram → POST /dibi/webhook  → fetch audio, upload to Soniox, create the job with webhook_url=/dibi/sx
//   Soniox   → POST /dibi/sx       → read the transcript, reply to the voice, delete job + file
// No state on the laptop. The one exception is the owner's own voice in the پسرخاله group: that transcript must be
// posted FROM HIS ACCOUNT (post_as_owner.py, Telethon), which only the laptop can do. If the laptop bridge is alive
// the text is queued for it (/laptop/poll → "dibi"); if not, Dibi replies as itself so the text is never lost.
// Auth: Telegram secret_token and Soniox webhook header are both derived from TG_WEBHOOK_SECRET (no new secret).
// Config (wrangler vars): DIBI_ALLOWED_USERS (default owner), DIBI_ALLOWED_CHATS, DIBI_OWNER_POST_CHATS.

const DIBI_MODEL = "stt-async-v6";
const sha256hex = async (s: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
const dibiSecret = (env: Env) => sha256hex("dibi:" + env.TG_WEBHOOK_SECRET);
const ids = (s: string | undefined) => new Set((s || "").split(",").map((x) => Number(x.trim())).filter(Boolean));

async function dtg(env: Env, method: string, body: unknown): Promise<any> {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${env.DIBI_BOT_TOKEN}/${method}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const j = (await r.json()) as any;
      if (j.ok || r.status < 500) return j;
    } catch {}
    await new Promise((res) => setTimeout(res, 1500 * (i + 1)));
  }
  return { ok: false };
}

function dibiChunks(text: string, n = 4000): string[] {
  const out: string[] = [];
  let s = text;
  while (s.length > n) {
    let cut = s.lastIndexOf("\n", n);
    if (cut < n / 2) cut = s.lastIndexOf(" ", n);
    if (cut < n / 2) cut = n;
    out.push(s.slice(0, cut));
    s = s.slice(cut).replace(/^\s+/, "");
  }
  if (s) out.push(s);
  return out;
}

// Every part replies to the voice, so readers (call_sync.py) can collect the whole transcript.
async function dibiReply(env: Env, chat: number, replyTo: number, thread: number, text: string) {
  for (const part of dibiChunks(text)) {
    await dtg(env, "sendMessage", {
      chat_id: chat, ...(thread && { message_thread_id: thread }),
      reply_parameters: { message_id: replyTo, allow_sending_without_reply: true }, text: part,
    });
  }
}

const audioOf = (m: any) => m?.voice || m?.audio || m?.video_note
  || (m?.document && /^(audio|video)\//.test(m.document.mime_type || "") ? m.document : null);

const failText = (err: string) => /balance|402/i.test(err)
  ? "اعتبار سونیکس تموم شده؛ از console.soniox.com شارژش کن."
  : "نتونستم تبدیلش کنم، یه بار دیگه بفرست.";

async function dibiWebhook(req: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
  if (!env.DIBI_BOT_TOKEN || !env.SONIOX_API_KEY) return new Response("dibi not configured", { status: 503 });
  if (req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== (await dibiSecret(env))) {
    return new Response("forbidden", { status: 403 });
  }
  const u = (await req.json()) as any;
  const h = hub(env);
  const ownerId = Number(env.TG_OWNER_ID);
  if (u.callback_query) {
    if (await h.claimKey("u" + u.update_id)) {
      if (!(await dibiShopCallback(env, u.callback_query))) await dibiCallback(env, u.callback_query, ownerId);
    }
    return new Response("ok");
  }
  const m = u.message;
  if (!m?.chat) return new Response("ok");
  if (!(await h.claimKey("u" + u.update_id))) return new Response("ok"); // Telegram retry
  const priv = m.chat.type === "private";
  if (priv && m.from && m.from.id !== ownerId) await h.dibiPut("dibiKnown", m.from.id, dibiUserOf(m.from));
  const users = ids(env.DIBI_ALLOWED_USERS || env.TG_OWNER_ID);
  const granted = await h.dibiGet("dibiUsers");
  const chats = ids(env.DIBI_ALLOWED_CHATS);
  const allowed = users.has(m.from?.id) || String(m.from?.id) in granted || chats.has(m.chat.id);
  const thread = m.is_topic_message ? m.message_thread_id : 0;
  const text = (m.text || "").trim();

  // Owner's admin panel (private chat only). Forwarded voices still get transcribed below.
  if (priv && m.from?.id === ownerId && !audioOf(m) && (await dibiAdmin(env, m, text))) return new Response("ok");

  // Buyers (everyone without free access): /start, /buy, /me and receipt photos go to the shop.
  if (priv && !allowed && (await dibiShopMessage(env, m, text))) return new Response("ok");

  if (priv && /^\/(start|help)\b/.test(text)) {
    await dibiReply(env, m.chat.id, m.message_id, 0,
      "سلام! من دیبی‌ام 🎙️ ویس، فایل صوتی یا ویدیو‌مسیج بفرست، متنش رو برات می‌نویسم.\nتو گروه هم اگه منو اضافه کنی، ویس‌ها رو خودم می‌نویسم؛ یا روی یه ویس ریپلای کن و منو منشن کن."
      + (m.from?.id === ownerId ? "\n\n👑 پنل مدیریت آدم‌ها: /panel" : ""));
    return new Response("ok");
  }

  let target: any = null;
  if (audioOf(m)) target = m;
  else if (m.reply_to_message && audioOf(m.reply_to_message) && /@\w*bot\b/i.test(text)) {
    const me = await dtg(env, "getMe", {});
    if (me.ok && new RegExp(`@${me.result.username}\\b`, "i").test(text)) target = m.reply_to_message;
  }
  if (!target) return new Response("ok");
  const a = audioOf(target);

  // Paid use: charge the sender's subscription, then the trial. Free users (env lists, /add, allowed chats) skip it.
  let charged: { sec: number; from: "sub" | "trial" } | null = null;
  if (!allowed) {
    if (!m.from) return new Response("ok");
    const sec = Math.max(1, a.duration || Math.ceil((a.file_size || 0) / 16000) || 60);
    const use = await h.dibiUse(m.from.id, dibiUserOf(m.from), sec);
    if (!use.ok) {
      if (priv) await dibiNoBalance(env, m, use.acc, sec);
      else if (target !== m) await dibiReply(env, m.chat.id, m.message_id, thread, "اعتبار دیبی‌ات تموم شده؛ تو پی‌وی ربات /buy رو بزن 🙂");
      return new Response("ok");
    }
    charged = { sec, from: use.from! };
  }

  const ownerPost = ids(env.DIBI_OWNER_POST_CHATS || env.TG_GROUP_ID).has(m.chat.id) && target.from?.id === ownerId;
  if ((a.file_size || 0) > 20 * 1024 * 1024) {
    await dibiReply(env, m.chat.id, target.message_id, thread,
      "این فایل از ۲۰ مگابایت بزرگ‌تره و تلگرام اجازه نمی‌ده ربات دانلودش کنه. فشرده‌ترش کن یا تیکه‌تیکه بفرست.");
    return new Response("ok");
  }
  await dtg(env, "sendChatAction", { chat_id: m.chat.id, ...(thread && { message_thread_id: thread }), action: "typing" });

  // Start the Soniox job now (synchronously: no waitUntil time limit; Telegram retries are de-duped above).
  const H = { Authorization: `Bearer ${env.SONIOX_API_KEY}` };
  let fid = "";
  try {
    const gf = await dtg(env, "getFile", { file_id: a.file_id });
    if (!gf.ok) throw new Error("getFile: " + (gf.description || "?"));
    const audio = await fetch(`https://api.telegram.org/file/bot${env.DIBI_BOT_TOKEN}/${gf.result.file_path}`);
    if (!audio.ok) throw new Error("download " + audio.status);
    const name = a.file_name || (gf.result.file_path.split("/").pop() || "audio.ogg").replace(/\.oga$/i, ".ogg");
    const fd = new FormData();
    fd.append("file", new Blob([await audio.arrayBuffer()]), name);
    const up = await fetch("https://api.soniox.com/v1/files", { method: "POST", headers: H, body: fd });
    if (!up.ok) throw new Error("soniox upload " + up.status + ": " + (await up.text()).slice(0, 200));
    fid = ((await up.json()) as { id: string }).id;
    const cb = new URL("/dibi/sx", req.url);
    cb.search = new URLSearchParams({
      c: String(m.chat.id), m: String(target.message_id), t: String(thread || 0),
      s: (a.duration || 0) > 90 ? "1" : "0", o: ownerPost ? "1" : "0",
    }).toString();
    const cfg: Record<string, unknown> = {
      model: DIBI_MODEL, file_id: fid, language_hints: ["fa", "en"], client_reference_id: "dibi",
      webhook_url: cb.toString(), webhook_auth_header_name: "X-Dibi-Auth", webhook_auth_header_value: await dibiSecret(env),
    };
    if ((a.duration || 0) > 90) cfg.enable_speaker_diarization = true;
    const tr = await fetch("https://api.soniox.com/v1/transcriptions", {
      method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify(cfg),
    });
    if (!tr.ok) throw new Error("soniox create " + tr.status + ": " + (await tr.text()).slice(0, 200));
    console.log("dibi started", m.chat.id, target.message_id);
  } catch (e) {
    const err = String((e as Error).message || e).slice(0, 300);
    console.error("dibi start", err);
    if (fid) await fetch(`https://api.soniox.com/v1/files/${fid}`, { method: "DELETE", headers: H }).catch(() => {});
    if (charged) await h.dibiRefund(m.from.id, charged.sec, charged.from);
    await dibiDeliver(env, { chat: m.chat.id, msg: target.message_id, thread, ownerPost, fail: err });
  }
  return new Response("ok");
}

// ── دیبی access panel (2026-11-24) ────────────────────────────────────────────────────────────────────────
// The owner manages who may use Dibi from his private chat with the bot:
//   /panel             list of users with access + pending requests, with ❌ / ✅ buttons
//   /add <id|@user>    grant · /remove <id|@user> revoke
//   send a numeric id, an @username, a contact, or forward any message from the person → a card with a button
// Strangers who /start or send a voice get «request sent»; the owner gets a card with ✅ / 🚫.
// Users in env DIBI_ALLOWED_USERS stay allowed and are shown as fixed (no button).
const dibiUserOf = (f: any): DibiUser => ({
  name: [f.first_name, f.last_name].filter(Boolean).join(" ") || String(f.id),
  ...(f.username && { username: f.username }), at: Date.now(),
});
const dibiLabel = (id: number | string, u?: { name?: string; username?: string }) =>
  `${u?.name || "بی‌نام"}${u?.username ? " @" + u.username : ""} — ${id}`;

async function dibiFind(env: Env, arg: string): Promise<{ id: number; u?: DibiUser } | null> {
  const h = hub(env);
  const lists = [await h.dibiGet("dibiUsers"), await h.dibiGet("dibiPending"), await h.dibiGet("dibiKnown")];
  if (/^\d{4,15}$/.test(arg)) {
    const id = Number(arg);
    for (const l of lists) if (l[id]) return { id, u: l[id] };
    const c = await dtg(env, "getChat", { chat_id: id });
    return { id, u: c.ok && c.result.type === "private" ? dibiUserOf(c.result) : undefined };
  }
  const name = arg.replace(/^@/, "").toLowerCase();
  if (!/^\w{4,32}$/.test(name)) return null;
  for (const l of lists) for (const [id, u] of Object.entries(l)) if (u.username?.toLowerCase() === name) return { id: Number(id), u };
  return null;
}

async function dibiCard(env: Env, chat: number, id: number, u?: DibiUser, head = "") {
  const has = ids(env.DIBI_ALLOWED_USERS).has(id) || String(id) in (await hub(env).dibiGet("dibiUsers"));
  await dtg(env, "sendMessage", {
    chat_id: chat,
    text: `${head}👤 ${dibiLabel(id, u)}\nوضعیت: ${has ? "✅ دسترسی دارد" : "⛔️ دسترسی ندارد"}`,
    reply_markup: { inline_keyboard: [[has
      ? { text: "❌ گرفتن دسترسی", callback_data: `r:${id}` }
      : { text: "✅ دادن دسترسی", callback_data: `g:${id}` }]] },
  });
}

async function dibiPanel(env: Env): Promise<{ text: string; reply_markup: unknown }> {
  const h = hub(env);
  const users = await h.dibiGet("dibiUsers");
  const pending = Object.entries(await h.dibiGet("dibiPending")).filter(([, u]) => !u.denied);
  const fixed = [...ids(env.DIBI_ALLOWED_USERS)].filter((x) => x !== Number(env.TG_OWNER_ID) && !(String(x) in users));
  const lines = ["👥 مدیریت آدم‌های دیبی", ""];
  const ue = Object.entries(users);
  lines.push(`✅ دسترسی دارن (${ue.length + fixed.length}):`);
  for (const [id, u] of ue) lines.push("• " + dibiLabel(id, u));
  for (const id of fixed) lines.push("• " + id + " (ثابت در تنظیمات)");
  if (!ue.length && !fixed.length) lines.push("— هنوز کسی نیست");
  if (pending.length) {
    lines.push("", `⏳ در انتظار تأیید (${pending.length}):`);
    for (const [id, u] of pending) lines.push("• " + dibiLabel(id, u));
  }
  lines.push("", "➕ برای اضافه کردن: آیدی عددی یا @یوزرنیم رو بفرست، یه پیام ازش فوروارد کن، یا کانتکتش رو بفرست.",
    "دستورها: /add آیدی · /remove آیدی");
  const kb: unknown[][] = [];
  for (const [id, u] of ue) kb.push([{ text: `❌ ${u.name}`.slice(0, 60), callback_data: `r:${id}:p` }]);
  for (const [id, u] of pending) kb.push([
    { text: `✅ ${u.name}`.slice(0, 40), callback_data: `g:${id}:p` },
    { text: "🚫 رد", callback_data: `x:${id}:p` },
  ]);
  kb.push([{ text: "🔄 تازه کردن", callback_data: "p" }]);
  return { text: lines.join("\n"), reply_markup: { inline_keyboard: kb } };
}

// Owner messages in private chat. Returns true if it was an admin action.
async function dibiAdmin(env: Env, m: any, text: string): Promise<boolean> {
  const chat = m.chat.id;
  const say = (t: string) => dtg(env, "sendMessage", { chat_id: chat, text: t });
  if (/^\/(panel|users)\b/.test(text) || /^(پنل|آدم‌ها|آدما)$/.test(text)) {
    await dtg(env, "sendMessage", { chat_id: chat, ...(await dibiPanel(env)) });
    return true;
  }
  const fo = m.forward_origin;
  if (fo) {
    if (fo.type === "user") { const u = dibiUserOf(fo.sender_user); await dibiCard(env, chat, fo.sender_user.id, u); }
    else await say("این آدم فوروارد پیامش رو بسته و تلگرام آیدیش رو به ربات نمی‌ده 😕\nبگو خودش به دیبی /start بزنه؛ درخواستش برات میاد و با یه دکمه تأییدش می‌کنی.");
    return true;
  }
  if (m.contact) {
    if (m.contact.user_id) await dibiCard(env, chat, m.contact.user_id, { name: [m.contact.first_name, m.contact.last_name].filter(Boolean).join(" "), at: Date.now() });
    else await say("این کانتکت تلگرام نداره یا آیدیش معلوم نیست.");
    return true;
  }
  if (await dibiShopAdmin(env, m, text)) return true;
  const cmd = text.match(/^\/(add|remove|del)(?:@\w+)?\s*(\S*)/);
  const bare = !cmd && /^(@\w{4,32}|\d{4,15})$/.test(text) ? text : "";
  if (!cmd && !bare) return false;
  const arg = cmd ? cmd[2] : bare;
  if (!arg) { await say("بعد از دستور آیدی عددی یا @یوزرنیم رو بنویس. مثلاً: /add 123456789"); return true; }
  const f = await dibiFind(env, arg);
  if (!f) {
    await say(`«${arg}» رو پیدا نکردم. ربات فقط کسایی رو با یوزرنیم می‌شناسه که یه بار بهش پیام داده باشن.\nبگو به دیبی /start بزنه، یا یه پیام ازش برام فوروارد کن، یا آیدی عددیش رو بفرست.`);
    return true;
  }
  if (cmd && cmd[1] === "add") await dibiGrant(env, f.id, f.u, true);
  else if (cmd) await dibiRevoke(env, f.id, true);
  else await dibiCard(env, chat, f.id, f.u);
  return true;
}

async function dibiGrant(env: Env, id: number, u: DibiUser | undefined, tell: boolean) {
  const h = hub(env);
  const known = u || (await h.dibiGet("dibiPending"))[id] || (await h.dibiGet("dibiKnown"))[id] || { name: String(id), at: 0 };
  await h.dibiPut("dibiUsers", id, { name: known.name, ...(known.username && { username: known.username }), at: Date.now() });
  await h.dibiPut("dibiPending", id, null);
  const r = await dtg(env, "sendMessage", { chat_id: id, text: "✅ دسترسی‌ات به دیبی فعال شد 🎙️\nویس، فایل صوتی یا ویدیومسیج بفرست، متنش رو برات می‌نویسم." });
  if (tell) await dtg(env, "sendMessage", { chat_id: Number(env.TG_OWNER_ID),
    text: `✅ دسترسی داده شد: ${dibiLabel(id, known)}` + (r.ok ? "" : "\n(هنوز به دیبی /start نزده، برای همین خبرش نکردم. هر وقت بزنه کار می‌کنه.)") });
  return known;
}

async function dibiRevoke(env: Env, id: number, tell: boolean) {
  const had = await hub(env).dibiPut("dibiUsers", id, null);
  const fixed = ids(env.DIBI_ALLOWED_USERS).has(id);
  if (tell) await dtg(env, "sendMessage", { chat_id: Number(env.TG_OWNER_ID), text: fixed
    ? `⚠️ ${id} توی تنظیمات Worker (DIBI_ALLOWED_USERS) ثابت شده؛ از اونجا باید برداشته بشه.`
    : had ? `❌ دسترسی ${id} گرفته شد.` : `${id} از قبل دسترسی نداشت.` });
  return { had, fixed };
}

// ── دیبی shop (2026-11-27) ───────────────────────────────────────────────────────────────────────────────
// Same flow as the AUT courses sales bot (aut-courses-license): pick a plan → order with a unique amount →
// card transfer → the bank SMS reaches /dibi/sms (via the license Worker) → paid, hours added, buyer told.
// If the SMS doesn't match (amount rounded), the buyer sends a receipt photo and the owner approves it with a button.
// Every new account gets trialMin free minutes once. Users with free access (/add, env lists) never pay.
const fa = (n: number) => Math.round(n).toLocaleString("fa-IR");
const toman = (n: number) => `${fa(n)} تومان`;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const faDate = (ms: number) => new Date(ms).toLocaleDateString("fa-IR", { timeZone: "Asia/Tehran", month: "long", day: "numeric" });
const mins = (sec: number) => fa(Math.floor(sec / 60));
const btn = (text: string, data: string) => ({ text, callback_data: data });
const copy = (text: string, value: string | number) => ({ text, copy_text: { text: String(value) } });

function dibiStatus(acc: DibiAcc): string {
  const lines: string[] = [];
  if (acc.until > Date.now()) lines.push(`✅ اشتراک فعال تا ${faDate(acc.until)} · ${mins(acc.secLeft)} دقیقه مونده`);
  else if (acc.until) lines.push("⌛️ اشتراکت تموم شده.");
  if (acc.trialLeft > 0) lines.push(`🎁 ${mins(acc.trialLeft)} دقیقه‌ی رایگان داری.`);
  if (!lines.length) lines.push("دقیقه‌ی رایگانت تموم شده.");
  return lines.join("\n");
}

async function dibiShopSay(env: Env, chat: number, text: string, kb: unknown[][], edit?: any) {
  const body = { chat_id: chat, text, parse_mode: "HTML", reply_markup: { inline_keyboard: kb } };
  if (edit) {
    const r = await dtg(env, "editMessageText", { ...body, message_id: edit.message_id });
    if (r.ok || /not modified/.test(r.description || "")) return;
  }
  await dtg(env, "sendMessage", body);
}

async function dibiHome(env: Env, from: any, edit?: any) {
  const h = hub(env);
  const [acc, shop] = await Promise.all([h.dibiAccount(from.id), h.dibiShop()]);
  const fresh = !acc.until && acc.trialLeft === shop.trialMin * 60;
  await dibiShopSay(env, from.id,
    `سلام${from.first_name ? " " + esc(from.first_name) : ""}! من <b>دیبی</b>‌ام 🎙️\n` +
    "ویس، فایل صوتی یا ویدیومسیج بفرست، متنش رو (فارسی یا انگلیسی) برات می‌نویسم. ویس‌های طولانی رو با جدا کردن گوینده‌ها می‌نویسم.\n\n" +
    (fresh ? `🎁 <b>${fa(shop.trialMin)} دقیقه‌ی اول رایگانه.</b> همین الان یه ویس بفرست و امتحانش کن.\n\n` : dibiStatus(acc) + "\n\n") +
    "تو گروه هم اضافه‌م کنی، ویس‌های تو رو می‌نویسم.",
    [[btn("💳 خرید اشتراک", "s:buy")], [btn("📊 وضعیت من", "s:me")]], edit);
}

async function dibiPrices(env: Env, from: any, edit?: any) {
  const shop = await hub(env).dibiShop();
  if (!shop.plans.length || !shop.card) {
    await dibiShopSay(env, from.id, "⏳ فروش هنوز باز نشده؛ کمی بعد دوباره سر بزن.", [[btn("🔙 برگشت", "s:home")]], edit);
    return;
  }
  const perMonth = (p: DibiPlan) => p.toman / p.days;
  const best = Math.min(...shop.plans.map(perMonth));
  await dibiShopSay(env, from.id,
    "💳 <b>اشتراک دیبی</b>\n\n" + shop.plans.map((p) =>
      `▫️ ${esc(p.label)}: <b>${toman(p.toman)}</b> · تا ${fa(p.hours)} ساعت صوت` +
      (shop.plans.length > 1 && perMonth(p) === best ? " ⭐️ به‌صرفه‌تر" : "")).join("\n") +
    "\n\nپرداخت کارت‌به‌کارته و چند دقیقه بعد از واریز، خودکار فعال می‌شه.",
    [...shop.plans.map((p) => [btn(`🛒 ${p.label} · ${toman(p.toman)}`, `s:b:${p.days}`)]), [btn("🔙 برگشت", "s:home")]], edit);
}

async function dibiOrderPage(env: Env, from: any, days: number, edit?: any) {
  const h = hub(env);
  const shop = await h.dibiShop();
  const plan = shop.plans.find((p) => p.days === days);
  if (!plan || !shop.card) return dibiPrices(env, from, edit);
  const o = await h.dibiNewOrder(from.id, dibiUserOf(from), plan);
  if (!o) { await dibiShopSay(env, from.id, "⏳ الان سرمون شلوغه؛ چند دقیقه بعد دوباره امتحان کن.", [[btn("🔙 برگشت", "s:buy")]], edit); return; }
  const digits = /\d[\d -]{14,22}\d/.exec(shop.card)?.[0].replace(/\D/g, "") ?? "";
  const rest = shop.card.replace(/\d[\d -]{14,22}\d/, "").replace(/^[\s:،,-]+|[\s:،,-]+$/g, "").trim();
  await dibiShopSay(env, from.id,
    `🧾 <b>سفارش اشتراک ${esc(plan.label)}</b> (${fa(plan.hours)} ساعت)\n\n` +
    "<b>۱. این مبلغ رو دقیقاً کارت‌به‌کارت کن</b>\n" +
    `💰 <code>${o.rial}</code> ریال\n     یعنی ${toman(o.rial / 10)}\n\n` +
    "<b>۲. به این کارت</b>\n" + `💳 <code>${digits}</code>\n` + (rest ? `👤 ${esc(rest)}\n` : "") + "\n" +
    "<b>۳. تمام!</b> چند دقیقه بعد از واریز، اشتراکت خودکار فعال می‌شه و خبرت می‌کنم ✨\n\n" +
    "⚠️ مبلغ رو <b>رُند نکن</b>؛ از روی همین چند رقم آخر می‌شناسمت.\n⏳ این مبلغ تا ۲۴ ساعت معتبره.",
    [[copy("📋 کپی شماره کارت", digits), copy("📋 کپی مبلغ (ریال)", o.rial)],
      [copy("📋 کپی مبلغ (تومان)", o.rial / 10)],
      [btn("🧾 واریز کردم ولی خبری نشد", "s:late")], [btn("🔙 برگشت", "s:buy")]], edit);
}

async function dibiNoBalance(env: Env, m: any, acc: DibiAcc, sec: number) {
  const left = acc.until > Date.now() ? acc.secLeft : acc.trialLeft;
  const text = left > 0
    ? `این فایل حدود ${mins(sec)} دقیقه‌ست ولی ${mins(left)} دقیقه اعتبار داری. اشتراک بگیر یا فایل کوتاه‌تر بفرست.`
    : acc.until ? "⌛️ اعتبار دیبی‌ات تموم شده. برای ادامه اشتراک بگیر 👇" : "🎁 دقیقه‌های رایگانت تموم شد. اگه خوشت اومد، اشتراک بگیر 👇";
  await dtg(env, "sendMessage", { chat_id: m.chat.id, text, reply_parameters: { message_id: m.message_id, allow_sending_without_reply: true },
    reply_markup: { inline_keyboard: [[btn("💳 خرید اشتراک", "s:buy")]] } });
}

// A buyer's private message (not a voice). Returns true when handled.
async function dibiShopMessage(env: Env, m: any, text: string): Promise<boolean> {
  if (audioOf(m) || !m.from) return false;
  if (/^\/(buy|plans)\b/.test(text)) { await dibiPrices(env, m.from); return true; }
  if (/^\/(me|status)\b/.test(text)) {
    await dibiShopSay(env, m.from.id, dibiStatus(await hub(env).dibiAccount(m.from.id)), [[btn("💳 خرید / تمدید", "s:buy")]]);
    return true;
  }
  if (m.photo || m.document) {
    const o = (await hub(env).dibiOrders()).filter((x) => x.uid === m.from.id && x.status === "pending").pop();
    if (o) { await dibiReceipt(env, m, o); return true; }
  }
  await dibiHome(env, m.from);
  return true;
}

// Receipt photo for an open order → owner gets it with approve / reject buttons.
async function dibiReceipt(env: Env, m: any, o: DibiOrder) {
  const owner = Number(env.TG_OWNER_ID);
  await hub(env).dibiOrderSet(o.id, { receipt: true });
  await dtg(env, "forwardMessage", { chat_id: owner, from_chat_id: m.chat.id, message_id: m.message_id });
  await dtg(env, "sendMessage", { chat_id: owner,
    text: `🧾 رسید دیبی · سفارش #${o.id}\n👤 ${dibiLabel(o.uid, o)}\n💰 ${toman(o.rial / 10)} (${o.rial} ریال) · ${o.label}`,
    reply_markup: { inline_keyboard: [[btn("✅ تأیید", `s:ok:${o.id}`), btn("❌ رد", `s:no:${o.id}`)]] } });
  await dibiReply(env, m.chat.id, m.message_id, 0, "🧾 رسیدت رسید؛ بعد از بررسی خبرت می‌کنم (معمولاً چند ساعت).");
}

async function dibiPaid(env: Env, order: DibiOrder, acc: DibiAcc, how: string) {
  await dtg(env, "sendMessage", { chat_id: order.uid, parse_mode: "HTML",
    text: `🎉 <b>پرداختت تأیید شد. ممنون!</b>\n\n${dibiStatus(acc)}\n\nویس بفرست 🎙️` });
  await dtg(env, "sendMessage", { chat_id: Number(env.TG_OWNER_ID),
    text: `💰 فروش دیبی (${how}) · سفارش #${order.id}\n👤 ${dibiLabel(order.uid, order)}\n${order.label} · ${toman(order.rial / 10)}\nاعتبار تا ${faDate(acc.until)}` });
}

// Bank SMS forwarded by the license Worker. Only deposits; matching by the unique amount.
async function dibiOnSms(env: Env, sms: string) {
  const text = String(sms || "").replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)))
    .replace(/(\d)[,٬،](?=\d{3}\b)/g, "$1");
  if (/برداشت|خرید|withdraw/i.test(text) && !/واریز|deposit/i.test(text)) return { ok: true, matched: false, reason: "no_deposit" };
  const amounts: number[] = [];
  for (const x of text.matchAll(/(^|[^\d-])(\+?)(\d{5,12})(?!\d)/g)) {
    const before = text.slice(Math.max(0, (x.index ?? 0) + x[1].length - 12), (x.index ?? 0) + x[1].length);
    if (!/مانده|موجودی|balance/i.test(before)) amounts.push(Number(x[3]));
  }
  if (!amounts.length) return { ok: true, matched: false, reason: "no_deposit" };
  const r = await hub(env).dibiPay({ amounts });
  if (!r) return { ok: true, matched: false, reason: "no_order" };
  await dibiPaid(env, r.order, r.acc, "پیامک بانک");
  return { ok: true, matched: true, order: r.order.id };
}

// Shop buttons. Returns false for the access-panel buttons (handled by dibiCallback).
async function dibiShopCallback(env: Env, q: any): Promise<boolean> {
  const d = String(q.data || "");
  if (!d.startsWith("s:")) return false;
  const [, act, arg] = d.split(":");
  const answer = (t = "") => dtg(env, "answerCallbackQuery", { callback_query_id: q.id, text: t });
  const msg = q.message;
  if (act === "ok" || act === "no") {
    if (q.from?.id !== Number(env.TG_OWNER_ID)) { await answer("فقط صاحب ربات می‌تونه."); return true; }
    const id = Number(arg);
    if (act === "ok") {
      const r = await hub(env).dibiPay({ id });
      await answer(r ? "تأیید شد ✅" : "این سفارش باز نیست");
      if (r) await dibiPaid(env, r.order, r.acc, "رسید");
    } else {
      const o = await hub(env).dibiOrderSet(id, { status: "rejected" });
      await answer("رد شد");
      if (o) await dtg(env, "sendMessage", { chat_id: o.uid, text: "❌ رسیدت تأیید نشد. اگه فکر می‌کنی اشتباه شده، دوباره رسید واضح‌تر بفرست یا دوباره سفارش بده: /buy" });
    }
    if (msg) await dtg(env, "editMessageReplyMarkup", { chat_id: msg.chat.id, message_id: msg.message_id, reply_markup: { inline_keyboard: [] } });
    return true;
  }
  await answer();
  if (act === "home") await dibiHome(env, q.from, msg);
  else if (act === "buy") await dibiPrices(env, q.from, msg);
  else if (act === "b") await dibiOrderPage(env, q.from, Number(arg), msg);
  else if (act === "me") await dibiShopSay(env, q.from.id, dibiStatus(await hub(env).dibiAccount(q.from.id)),
    [[btn("💳 خرید / تمدید", "s:buy")], [btn("🔙 برگشت", "s:home")]], msg);
  else if (act === "late") await dibiShopSay(env, q.from.id,
    "معمولاً چند دقیقه طول می‌کشه. اگه تا نیم ساعت خبری نشد (مثلاً مبلغ رو رُند زدی)، <b>عکس رسید</b> رو همین‌جا بفرست تا دستی تأیید بشه.",
    [[btn("🔙 برگشت", "s:buy")]]);
  return true;
}

// Owner commands for the shop (private chat). Returns true when handled.
async function dibiShopAdmin(env: Env, m: any, text: string): Promise<boolean> {
  const h = hub(env);
  const say = (t: string) => dtg(env, "sendMessage", { chat_id: m.chat.id, text: t });
  const c = text.match(/^\/(sales|setplans|setcard|settrial|gift)(?:@\w+)?\s*([\s\S]*)$/);
  if (!c) return false;
  const [, cmd, rest] = c;
  if (cmd === "sales") {
    const [accs, orders, shop] = await Promise.all([h.dibiAccounts(), h.dibiOrders(), h.dibiShop()]);
    const now = Date.now();
    const active = Object.entries(accs).filter(([, a]) => a.until > now);
    const paid = orders.filter((o) => o.status === "paid");
    const month = paid.filter((o) => now - (o.paidAt || 0) < 30 * 86400_000);
    const open = orders.filter((o) => o.status === "pending" && now - o.at < DIBI_ORDER_TTL);
    await say([
      "💰 فروش دیبی", "",
      `مشترک فعال: ${fa(active.length)} · امتحان‌کننده: ${fa(Object.keys(accs).length)}`,
      `فروش ۳۰ روز اخیر: ${fa(month.length)} سفارش · ${toman(month.reduce((s, o) => s + o.toman, 0))}`,
      `کل فروش: ${fa(paid.length)} سفارش · ${toman(paid.reduce((s, o) => s + o.toman, 0))}`,
      ...(open.length ? ["", "⏳ سفارش باز:", ...open.map((o) => `#${o.id} ${o.name} · ${o.rial} ریال${o.receipt ? " · رسید فرستاده" : ""}`)] : []),
      ...(active.length ? ["", "✅ مشترک‌ها:", ...active.map(([id, a]) => `• ${dibiLabel(id, a)} · تا ${faDate(a.until)} · ${mins(a.secLeft)} دقیقه`)] : []),
      "", `پلن‌ها: ${shop.plans.map((p) => `${p.days}=${p.toman}:${p.hours}:${p.label}`).join("  ")}`,
      `رایگان: ${fa(shop.trialMin)} دقیقه · کارت: ${shop.card ? "✅" : "❌ تنظیم نشده"}`,
      "", "/setplans 30=49000:10:۱ ماهه 90=129000:30:۳ ماهه", "/setcard شماره کارت و نام", "/settrial 30", "/gift آیدی روز ساعت",
    ].join("\n"));
  } else if (cmd === "setplans") {
    const plans = rest.trim().split(/\s+(?=\d+=)/).map((x) => x.match(/^(\d+)=(\d+):(\d+):(.+)$/))
      .filter((x): x is RegExpMatchArray => !!x).map((x) => ({ days: +x[1], toman: +x[2], hours: +x[3], label: x[4].trim() }));
    if (!plans.length) await say("فرمت: /setplans 30=49000:10:۱ ماهه 90=129000:30:۳ ماهه\n(روز=تومان:ساعت:اسم)");
    else { await h.dibiShopSet({ plans }); await say("✅ پلن‌ها:\n" + plans.map((p) => `${p.label}: ${toman(p.toman)} · ${p.days} روز · ${p.hours} ساعت`).join("\n")); }
  } else if (cmd === "setcard") {
    if (!/\d{16}/.test(rest.replace(/\D/g, ""))) await say("فرمت: /setcard 6219... به نام ... (بانک ...)");
    else { await h.dibiShopSet({ card: rest.trim() }); await say("✅ کارت ثبت شد."); }
  } else if (cmd === "settrial") {
    await h.dibiShopSet({ trialMin: Math.max(0, Number(rest) || 0) });
    await say(`✅ دقیقه‌ی رایگان برای آدم‌های تازه: ${fa(Number(rest) || 0)}`);
  } else if (cmd === "gift") {
    const [who, days, hours] = rest.trim().split(/\s+/);
    const f = who ? await dibiFind(env, who) : null;
    if (!f || !Number(days)) { await say("فرمت: /gift آیدی‌یا‌@یوزرنیم روز ساعت — مثلاً /gift 123456 30 10"); return true; }
    const acc = await h.dibiCredit(f.id, f.u || { name: String(f.id), at: 0 }, Number(days), Number(hours) || 0, 0);
    await say(`🎁 داده شد: ${dibiLabel(f.id, f.u)}\n${dibiStatus(acc)}`);
    await dtg(env, "sendMessage", { chat_id: f.id, text: `🎁 اشتراک هدیه گرفتی!\n${dibiStatus(acc)}` });
  }
  return true;
}

async function dibiCallback(env: Env, q: any, ownerId: number) {
  const answer = (t: string) => dtg(env, "answerCallbackQuery", { callback_query_id: q.id, text: t });
  if (q.from?.id !== ownerId) { await answer("فقط صاحب ربات می‌تونه."); return; }
  const [act, sid, from] = String(q.data || "").split(":");
  const id = Number(sid);
  const msg = q.message;
  let toast = "";
  let cardText = "";
  if (act === "g" && id) {
    const u = await dibiGrant(env, id, undefined, false);
    toast = "دسترسی داده شد ✅"; cardText = `✅ دسترسی داده شد\n👤 ${dibiLabel(id, u)}`;
  } else if (act === "r" && id) {
    const { had, fixed } = await dibiRevoke(env, id, false);
    toast = fixed ? "این آیدی در تنظیمات Worker ثابت است" : had ? "دسترسی گرفته شد ❌" : "از قبل دسترسی نداشت";
    cardText = fixed ? "" : `❌ دسترسی گرفته شد — ${id}`;
  } else if (act === "x" && id) {
    const h = hub(env);
    const u = (await h.dibiGet("dibiPending"))[id];
    await h.dibiPut("dibiPending", id, { ...(u || { name: String(id), at: Date.now() }), denied: true });
    toast = "درخواست رد شد"; cardText = `🚫 درخواست رد شد\n👤 ${dibiLabel(id, u)}`;
  }
  await answer(toast);
  if (!msg) return;
  if (act === "p" || from === "p") {
    await dtg(env, "editMessageText", { chat_id: msg.chat.id, message_id: msg.message_id, ...(await dibiPanel(env)) });
  } else if (cardText) {
    await dtg(env, "editMessageText", { chat_id: msg.chat.id, message_id: msg.message_id, text: cardText,
      reply_markup: { inline_keyboard: [[act === "g"
        ? { text: "❌ گرفتن دسترسی", callback_data: `r:${id}` }
        : { text: "✅ دادن دسترسی", callback_data: `g:${id}` }]] } });
  }
}

// One-time setup after deploy: webhook must also deliver callback_query (the panel buttons).
async function dibiSetup(req: Request, env: Env) {
  const owner = Number(env.TG_OWNER_ID);
  const hook = await dtg(env, "setWebhook", {
    url: new URL("/dibi/webhook", req.url).toString(), secret_token: await dibiSecret(env),
    allowed_updates: ["message", "callback_query"],
  });
  const cmds = await dtg(env, "setMyCommands", { commands: [
    { command: "start", description: "شروع" },
    { command: "buy", description: "خرید اشتراک" },
    { command: "me", description: "اعتبار من" },
  ] });
  const own = await dtg(env, "setMyCommands", {
    scope: { type: "chat", chat_id: owner },
    commands: [
      { command: "panel", description: "مدیریت آدم‌ها" },
      { command: "sales", description: "فروش و مشترک‌ها" },
      { command: "gift", description: "هدیه: /gift آیدی روز ساعت" },
      { command: "add", description: "دادن دسترسی: /add آیدی یا @یوزرنیم" },
      { command: "remove", description: "گرفتن دسترسی: /remove آیدی" },
      { command: "start", description: "شروع" },
    ],
  });
  return { hook, cmds, own };
}

async function dibiSoniox(req: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
  if (req.headers.get("X-Dibi-Auth") !== (await dibiSecret(env))) return new Response("forbidden", { status: 403 });
  const url = new URL(req.url);
  const p = (await req.json().catch(() => ({}))) as { id?: string; status?: string };
  if (!p.id) return new Response("ok");
  const h = hub(env);
  if (!(await h.claimKey("sx" + p.id))) return new Response("ok"); // Soniox retry
  const chat = Number(url.searchParams.get("c")), msg = Number(url.searchParams.get("m"));
  const thread = Number(url.searchParams.get("t")) || 0;
  const speakers = url.searchParams.get("s") === "1", ownerPost = url.searchParams.get("o") === "1";
  const H = { Authorization: `Bearer ${env.SONIOX_API_KEY}` };
  let fid = "";
  try {
    const job = (await (await fetch(`https://api.soniox.com/v1/transcriptions/${p.id}`, { headers: H })).json()) as any;
    fid = job.file_id || "";
    if (job.status !== "completed") throw new Error(job.error_message || "transcription " + (job.status || p.status));
    const res = (await (await fetch(`https://api.soniox.com/v1/transcriptions/${p.id}/transcript`, { headers: H })).json()) as any;
    const tokens: { text: string; speaker?: string }[] = res.tokens || [];
    let text = "";
    if (!speakers) text = (res.text || tokens.map((t) => t.text).join("")).trim();
    else {
      let cur: string | undefined;
      for (const t of tokens) {
        if (t.speaker && t.speaker !== cur) {
          cur = t.speaker;
          text += (text ? "\n\n" : "") + `گوینده ${cur}: ` + t.text.replace(/^\s+/, "");
        } else text += t.text;
      }
      text = text.trim();
    }
    console.log("dibi ok", chat, msg, text.length + "ch");
    await dibiDeliver(env, { chat, msg, thread, ownerPost, text: text || "(متنی شنیده نشد)" });
  } catch (e) {
    const err = String((e as Error).message || e).slice(0, 300);
    console.error("dibi sx", err);
    await dibiDeliver(env, { chat, msg, thread, ownerPost, fail: err });
  } finally {
    await fetch(`https://api.soniox.com/v1/transcriptions/${p.id}`, { method: "DELETE", headers: H }).catch(() => {});
    if (fid) await fetch(`https://api.soniox.com/v1/files/${fid}`, { method: "DELETE", headers: H }).catch(() => {});
  }
  return new Response("ok");
}

// Owner's voice in the پسرخاله group + laptop alive → the bridge posts it as him (or answers the failure once).
// Everything else (or laptop off) → Dibi replies as itself.
async function dibiDeliver(env: Env, d: { chat: number; msg: number; thread: number; ownerPost: boolean; text?: string; fail?: string }) {
  if (d.ownerPost && (await hub(env).laptopAlive())) {
    await hub(env).pushDibi({ chat_id: d.chat, message_id: d.msg, ...(d.text ? { text: d.text } : { fail: d.fail || "" }) });
    return;
  }
  await dibiSend(env, d.chat, d.msg, d.thread, d.text ?? failText(d.fail || ""));
}

// Long transcripts (2026-11-17, owner): text that does not fit in ONE Telegram message (4096 chars) is sent as a
// .txt file replying to the voice, with a short summary as the caption (GLM via HooshCode). If the summary fails,
// the caption says so; the file always goes out. If the file upload fails, fall back to chunked messages.
const TG_MAX = 4096, CAPTION_MAX = 1024;
async function dibiSend(env: Env, chat: number, replyTo: number, thread: number, text: string) {
  if (text.length <= TG_MAX) { await dibiReply(env, chat, replyTo, thread, text); return { mode: "text" }; }
  await dtg(env, "sendChatAction", { chat_id: chat, ...(thread && { message_thread_id: thread }), action: "upload_document" });
  const summary = await dibiSummary(env, text);
  let caption = "📄 متن کامل توی فایل.\n\n" + (summary ? "خلاصه:\n" + summary : "(خلاصه آماده نشد.)");
  let extra = "";
  if (caption.length > CAPTION_MAX) { extra = caption; caption = "📄 متن کامل توی فایل؛ خلاصه پیام بعدی."; }
  const stamp = new Date(Date.now() + 3.5 * 3600_000).toISOString().slice(0, 16).replace("T", "_").replace(":", "-");
  const fd = new FormData();
  fd.append("chat_id", String(chat));
  if (thread) fd.append("message_thread_id", String(thread));
  if (replyTo) fd.append("reply_parameters", JSON.stringify({ message_id: replyTo, allow_sending_without_reply: true }));
  fd.append("caption", caption);
  fd.append("document", new Blob(["\uFEFF" + text], { type: "text/plain; charset=utf-8" }), `dibi_${stamp}.txt`);
  let ok = false;
  for (let i = 0; i < 3 && !ok; i++) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${env.DIBI_BOT_TOKEN}/sendDocument`, { method: "POST", body: fd });
      const j = (await r.json()) as any;
      ok = !!j.ok;
      if (!ok) console.error("dibi sendDocument", j.description);
      if (!ok && r.status < 500) break;
    } catch (e) { console.error("dibi sendDocument", (e as Error).message); }
  }
  if (!ok) { await dibiReply(env, chat, replyTo, thread, text); return { mode: "chunks", summary: !!summary }; }
  if (extra) await dibiReply(env, chat, replyTo, thread, extra);
  return { mode: "file", summary: !!summary };
}

async function dibiSummary(env: Env, text: string): Promise<string> {
  if (!env.HOOSH_AUTH_TOKEN) return "";
  try {
    const r = await fetch("https://claude.flearning.ir/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": env.HOOSH_AUTH_TOKEN, Authorization: `Bearer ${env.HOOSH_AUTH_TOKEN}`,
        "anthropic-version": "2023-06-01", "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "glm-5.3-flash", max_tokens: 3000,
        system: "You summarise transcripts of voice notes and calls. Write in the transcript's own language (usually Persian). " +
          "Give a faithful, concise summary: 3 to 7 short bullet lines starting with «• », covering the main points, decisions, " +
          "numbers, names and action items. No intro, no title, no markdown. Hard limit: 700 characters.",
        messages: [{ role: "user", content: "متن پیاده‌شده:\n\n" + text.slice(0, 120_000) }],
      }),
      signal: AbortSignal.timeout(90_000),
    });
    const j = (await r.json()) as any;
    if (!r.ok) { console.error("dibi summary", r.status, JSON.stringify(j).slice(0, 200)); return ""; }
    const out = (j.content || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("").trim();
    return out.replace(/\*\*/g, "").slice(0, 900);
  } catch (e) { console.error("dibi summary", (e as Error).message); return ""; }
}
