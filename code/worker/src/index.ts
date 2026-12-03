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
  DIBI_SHOP?: Fetcher; // service binding to the Worker «dibi-shop» (Dibi sales, 2026-11-27); workers.dev fetch between own Workers fails (1042)
  DIBI_SHOP_KEY?: string; // X-Shop-Key for it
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

  // دیبی minutes (2026-12-03): each delivered transcript is kept for DIBI_NOTE_DAYS under its own key, so the
  // «📋 صورتجلسه» button can turn it into minutes later. Only the newest DIBI_NOTE_MAX are kept.
  async noteSave(key: string, note: DibiNote): Promise<void> {
    await this.ctx.storage.put("note:" + key, note);
    const keys = (await this.ctx.storage.get<string[]>("noteKeys")) ?? [];
    keys.push(key);
    const drop = keys.splice(0, Math.max(0, keys.length - DIBI_NOTE_MAX));
    if (drop.length) await this.ctx.storage.delete(drop.map((k) => "note:" + k));
    await this.ctx.storage.put("noteKeys", keys);
  }

  async noteGet(key: string): Promise<DibiNote | null> {
    const n = await this.ctx.storage.get<DibiNote>("note:" + key);
    return n && Date.now() - n.at < DIBI_NOTE_DAYS * 86400_000 ? n : null;
  }

  // Each user's own template (/template): the headings their minutes should follow.
  async tplGet(uid: number): Promise<string> {
    return (await this.ctx.storage.get<Record<string, string>>("dibiTpl"))?.[uid] ?? "";
  }

  async tplSet(uid: number, tpl: string): Promise<void> {
    const all = (await this.ctx.storage.get<Record<string, string>>("dibiTpl")) ?? {};
    if (tpl) all[uid] = tpl; else delete all[uid];
    await this.ctx.storage.put("dibiTpl", all);
  }
}

type DibiNote = { text: string; chat: number; msg: number; at: number };
const DIBI_NOTE_MAX = 300, DIBI_NOTE_DAYS = 7;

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
// markup (inline buttons) goes on the last part only.
async function dibiReply(env: Env, chat: number, replyTo: number, thread: number, text: string, biz = "", markup?: unknown) {
  const parts = dibiChunks(text);
  for (let i = 0; i < parts.length; i++) {
    await dtg(env, "sendMessage", {
      chat_id: chat, ...(thread && { message_thread_id: thread }), ...(biz && { business_connection_id: biz }),
      reply_parameters: { message_id: replyTo, allow_sending_without_reply: true }, text: parts[i],
      ...(markup && i === parts.length - 1 ? { reply_markup: markup } : {}),
    });
  }
}

// Ordinary video files too (2026-12-03, owner: «گرفتن فایل ویدیو»); the 20 MB bot download limit still applies.
const audioOf = (m: any) => m?.voice || m?.audio || m?.video_note || m?.video
  || (m?.document && /^(audio|video)\//.test(m.document.mime_type || "") ? m.document : null);

// What Dibi does for the user (2026-12-03). Same points as DIBI_PITCH in ~/dibi-shop (HTML there, plain text here).
const DIBI_PITCH =
  "⏱ وقتت رو هدر نده: ویس ۵ دقیقه‌ای رو در چند ثانیه بخون، نه با گوش دادن.\n" +
  "🤫 بی‌صدا بفهم: تو جلسه، مترو یا کتابخونه هم بدون هدفون می‌فهمی چی گفتن.\n" +
  "📋 صورتجلسه‌ی آماده: جلسه یا کلاس رو ضبط کن و بفرست؛ زیر متن دکمه‌ی «صورتجلسه» رو بزن و خلاصه، تصمیم‌ها و کارهای بعدی رو تحویل بگیر " +
  "(قالب جلسه، کلاس، مصاحبه، تماس فروش، یا قالب خودت با /template).\n" +
  "👥 چند نفره هم بلدم: تو صدای طولانی گوینده‌ها رو جدا می‌نویسم.\n" +
  "🎬 هر فایلی: ویس، فایل صوتی، ویدیو و ویدیومسیج تا ۲۰ مگابایت؛ فارسی و انگلیسی.";
// Bot profile: short = under the name / in shares (≤120), long = the empty chat before /start (≤512).
const DIBI_SHORT_DESC = "ویس رو گوش نده، بخونش 🎙️ ویس، فایل صوتی و ویدیو رو به متن تبدیل می‌کنم و صورتجلسه‌ی آماده تحویل می‌دم.";
const DIBI_DESC =
  "ویس رو گوش نده، بخونش 🎙️\n\n" +
  "⏱ ویس طولانی رو در چند ثانیه بخون\n" +
  "🤫 بی‌صدا، بدون هدفون بفهم چی گفتن\n" +
  "📋 از جلسه و کلاس صورتجلسه بگیر: خلاصه، تصمیم‌ها، کارهای بعدی\n" +
  "👥 گوینده‌ها رو جدا می‌نویسم\n" +
  "🎬 ویس، فایل صوتی و ویدیو؛ فارسی و انگلیسی\n\n" +
  "🎁 دقیقه‌های اول رایگانه. «شروع» رو بزن و یه ویس بفرست.";

const DIBI_CALL_HELP =
  "👥 تو گروه: اضافه‌م کن، بعد روی هر ویسی ریپلای کن و بنویس /dibi (یا @DibinevisBot). فقط همون ویس رو می‌نویسم.\n" +
  "💬 تو پیوی بقیه (تلگرام پریمیوم): Settings ← Telegram Business ← Chatbots ← دیبی رو اضافه کن. بعد تو هر پیوی روی ویس ریپلای کن و بنویس «دیبی»؛ متنش همون‌جا میاد.";

// "Called": «دیبی», /dibi or the bot's @username. Group privacy mode is ON, so in ordinary groups only /dibi and
// @username reach the bot; plain «دیبی» works in Business chats and in groups where the bot is admin.
let dibiUsername = "";
async function dibiCalled(env: Env, text: string): Promise<boolean> {
  if (/(^|\s)(دیبی|دیبیه|\/dibi)(\s|$|@)/i.test(text)) return true;
  if (!/@\w+/.test(text)) return false;
  if (!dibiUsername) { const me = await dtg(env, "getMe", {}); if (me.ok) dibiUsername = me.result.username; }
  return !!dibiUsername && new RegExp(`@${dibiUsername}\\b`, "i").test(text);
}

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
      const data = String(u.callback_query.data || "");
      if (data.startsWith("s:")) await dibiShopCall(env, "/api/update", { update: u });
      else if (/^[nt]:/.test(data)) await dibiNoteCallback(env, u.callback_query);
      else await dibiCallback(env, u.callback_query, ownerId);
    }
    return new Response("ok");
  }
  if (u.business_message) {
    if (await h.claimKey("u" + u.update_id)) await dibiBusiness(req, env, u.business_message);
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

  // Own minutes template, for everyone (paid or not): /template <headings> · /template (show) · /template حذف
  if (priv && m.from && /^\/template(@\w+)?(\s|$)/.test(text)) { await dibiTemplateCmd(env, m, text); return new Response("ok"); }

  // Owner's admin panel (private chat only). Forwarded voices still get transcribed below.
  if (priv && m.from?.id === ownerId && !audioOf(m) && (await dibiAdmin(env, m, text))) return new Response("ok");

  // Buyers (everyone without free access): /start, /buy, /me and receipt photos go to the shop.
  if (priv && !allowed && !audioOf(m)) { await dibiShopCall(env, "/api/update", { update: u }); return new Response("ok"); }

  if (priv && /^\/(start|help)\b/.test(text)) {
    await dibiReply(env, m.chat.id, m.message_id, 0,
      "سلام! من دیبی‌ام 🎙️\nویس رو گوش نده، بخونش.\n\n" + DIBI_PITCH + "\n\n" + DIBI_CALL_HELP
      + (m.from?.id === ownerId ? "\n\n👑 پنل مدیریت آدم‌ها: /panel" : ""));
    return new Response("ok");
  }

  // Private chat: every voice. Groups (2026-11-27, owner): only when called, i.e. a reply to a voice with @bot,
  // «دیبی» or /dibi. Still automatic: the owner's own voices (پسرخاله group; Parda Calls, read by call_sync.py)
  // and chats in DIBI_ALLOWED_CHATS.
  let target: any = null;
  if (audioOf(m) && (priv || m.from?.id === ownerId || chats.has(m.chat.id))) target = m;
  else if (m.reply_to_message && audioOf(m.reply_to_message) && (await dibiCalled(env, text))) target = m.reply_to_message;
  if (!target) return new Response("ok");
  const a = audioOf(target);

  // Paid use: charge the sender's subscription, then the trial. Free users (env lists, /add, allowed chats) skip it.
  let charged: { sec: number; from: "sub" | "trial" } | null = null;
  if (!allowed) {
    if (!m.from) return new Response("ok");
    const sec = Math.max(1, a.duration || Math.ceil((a.file_size || 0) / 16000) || 60);
    const who = dibiUserOf(m.from);
    const use = await dibiShopCall(env, "/api/use", { id: m.from.id, name: who.name, username: who.username,
      sec, chat: m.chat.id, msg: m.message_id, priv, reply: target !== m, thread, kind: priv ? "pv" : "group" });
    if (use && !use.ok) return new Response("ok"); // the shop already told the user
    if (!use) console.error("dibi shop unreachable; serving anyway", m.from.id);
    if (use) charged = { sec, from: use.from };
  }

  const ownerPost = ids(env.DIBI_OWNER_POST_CHATS || env.TG_GROUP_ID).has(m.chat.id) && target.from?.id === ownerId;
  await dibiStartJob(req, env, { chat: m.chat.id, target, thread, ownerPost, payer: m.from?.id, charged });
  return new Response("ok");
}

// Download the audio, upload it to Soniox and create the job (its webhook → /dibi/sx delivers the text).
// biz = Telegram Business connection: the reply goes into the user's private chat, in his name.
async function dibiStartJob(req: Request, env: Env, o: {
  chat: number; target: any; thread: number; ownerPost: boolean; biz?: string; payer?: number;
  charged: { sec: number; from: "sub" | "trial" } | null;
}) {
  const { chat, target, thread, ownerPost, charged } = o;
  const biz = o.biz || "";
  const a = audioOf(target);
  if ((a.file_size || 0) > 20 * 1024 * 1024) {
    if (charged) await dibiShopCall(env, "/api/refund", { id: o.payer, sec: charged.sec, from: charged.from });
    await dibiReply(env, chat, target.message_id, thread,
      "این فایل از ۲۰ مگابایت بزرگ‌تره و تلگرام اجازه نمی‌ده ربات دانلودش کنه. فشرده‌ترش کن یا تیکه‌تیکه بفرست.", biz);
    return;
  }
  await dtg(env, "sendChatAction", { chat_id: chat, ...(thread && { message_thread_id: thread }), ...(biz && { business_connection_id: biz }), action: "typing" });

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
      c: String(chat), m: String(target.message_id), t: String(thread || 0),
      s: (a.duration || 0) > 90 ? "1" : "0", o: ownerPost ? "1" : "0", ...(biz && { b: biz }),
      // who paid for this voice, so a failed job can be refunded in /dibi/sx
      ...(charged && o.payer && { p: String(o.payer), f: charged.from, d: String(charged.sec) }),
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
    console.log("dibi started", chat, target.message_id, biz ? "biz" : "");
  } catch (e) {
    const err = String((e as Error).message || e).slice(0, 300);
    console.error("dibi start", err);
    if (fid) await fetch(`https://api.soniox.com/v1/files/${fid}`, { method: "DELETE", headers: H }).catch(() => {});
    if (charged) await dibiShopCall(env, "/api/refund", { id: o.payer, sec: charged.sec, from: charged.from });
    await dibiDeliver(env, { chat, msg: target.message_id, thread, ownerPost, biz, fail: err, paid: !!charged });
  }
}

// Telegram Business (2026-11-27): a Premium user links Dibi under Settings → Telegram Business → Chatbots. In any
// of his private chats he replies to a voice with «دیبی» (or @bot, /dibi); the text comes back there, in his name.
// Only the account owner can call it (not the other person), and the time comes off his own balance.
async function dibiBusiness(req: Request, env: Env, m: any) {
  const biz = m.business_connection_id;
  if (!biz || !m.reply_to_message || !audioOf(m.reply_to_message)) return;
  if (!(await dibiCalled(env, String(m.text || "").trim()))) return;
  const conn = await dtg(env, "getBusinessConnection", { business_connection_id: biz });
  const user = conn.ok ? conn.result.user : null;
  if (!user || m.from?.id !== user.id) return;
  if (conn.result.is_enabled === false) return;
  const target = m.reply_to_message;
  const a = audioOf(target);
  const free = ids(env.DIBI_ALLOWED_USERS || env.TG_OWNER_ID).has(user.id) || String(user.id) in (await hub(env).dibiGet("dibiUsers"));
  let charged: { sec: number; from: "sub" | "trial" } | null = null;
  if (!free) {
    const sec = Math.max(1, a.duration || Math.ceil((a.file_size || 0) / 16000) || 60);
    const who = dibiUserOf(user);
    // priv/reply false: the shop must not write into the business chat; we tell the user in the bot's own chat.
    const use = await dibiShopCall(env, "/api/use", { id: user.id, name: who.name, username: who.username, sec, chat: user.id, msg: 0, priv: false, reply: false, kind: "biz" });
    if (use && !use.ok) {
      await dtg(env, "sendMessage", { chat_id: user.id, text: "اعتبار دیبی‌ات برای این ویس کافی نیست 🙂 /buy" });
      return;
    }
    if (use) charged = { sec, from: use.from };
  }
  await dibiStartJob(req, env, { chat: m.chat.id, target, thread: 0, ownerPost: false, biz, payer: user.id, charged });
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
  if (/^\/(sales|user|report|setplans|setcard|settrial|gift)(\s|@|$)/.test(text)) { await dibiShopCall(env, "/api/update", { update: { message: m } }); return true; }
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

// Dibi sales (2026-11-27) live in their own Worker «dibi-shop» (~/dibi-shop: own D1, own SMS URL). This Worker only
// decides who is free (env lists, /add, allowed chats) and passes everything else to the shop. null = unreachable.
async function dibiShopCall(env: Env, path: string, body: unknown): Promise<any> {
  if (!env.DIBI_SHOP_KEY || !env.DIBI_SHOP) return null;
  try {
    const r = await env.DIBI_SHOP.fetch("https://dibi-shop" + path, {
      method: "POST", headers: { "X-Shop-Key": env.DIBI_SHOP_KEY, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    if (!r.ok) { console.error("dibi shop", path, r.status); return null; }
    return await r.json();
  } catch (e) { console.error("dibi shop", path, (e as Error).message); return null; }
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
    allowed_updates: ["message", "callback_query", "business_message"],
  });
  const cmds = await dtg(env, "setMyCommands", { commands: [
    { command: "start", description: "شروع" },
    { command: "buy", description: "خرید اشتراک" },
    { command: "me", description: "اعتبار من" },
    { command: "template", description: "قالب صورتجلسه‌ی خودم" },
  ] });
  const groups = await dtg(env, "setMyCommands", { scope: { type: "all_group_chats" },
    commands: [{ command: "dibi", description: "روی یه ویس ریپلای کن: متنش رو می‌نویسم" }] });
  const own = await dtg(env, "setMyCommands", {
    scope: { type: "chat", chat_id: owner },
    commands: [
      { command: "panel", description: "مدیریت آدم‌ها" },
      { command: "sales", description: "پنل فروش و مصرف" },
      { command: "user", description: "کارت کاربر: /user آیدی یا @یوزرنیم" },
      { command: "report", description: "گزارش روزانه همین الان" },
      { command: "gift", description: "هدیه: /gift آیدی روز ساعت" },
      { command: "add", description: "دادن دسترسی: /add آیدی یا @یوزرنیم" },
      { command: "remove", description: "گرفتن دسترسی: /remove آیدی" },
      { command: "start", description: "شروع" },
    ],
  });
  const desc = await dtg(env, "setMyDescription", { description: DIBI_DESC });
  const short = await dtg(env, "setMyShortDescription", { short_description: DIBI_SHORT_DESC });
  return { hook, cmds, groups, own, desc, short };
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
  const biz = url.searchParams.get("b") || "";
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
    await dibiDeliver(env, { chat, msg, thread, ownerPost, biz, text: text || "(متنی شنیده نشد)" });
  } catch (e) {
    const err = String((e as Error).message || e).slice(0, 300);
    console.error("dibi sx", err);
    const payer = Number(url.searchParams.get("p")) || 0;
    if (payer) await dibiShopCall(env, "/api/refund", { id: payer, sec: Number(url.searchParams.get("d")) || 0, from: url.searchParams.get("f") });
    await dibiDeliver(env, { chat, msg, thread, ownerPost, biz, fail: err, paid: !!payer });
  } finally {
    await fetch(`https://api.soniox.com/v1/transcriptions/${p.id}`, { method: "DELETE", headers: H }).catch(() => {});
    if (fid) await fetch(`https://api.soniox.com/v1/files/${fid}`, { method: "DELETE", headers: H }).catch(() => {});
  }
  return new Response("ok");
}

// Owner's voice in the پسرخاله group + laptop alive → the bridge posts it as him (or answers the failure once).
// Everything else (or laptop off) → Dibi replies as itself.
async function dibiDeliver(env: Env, d: { chat: number; msg: number; thread: number; ownerPost: boolean; biz?: string; text?: string; fail?: string; paid?: boolean }) {
  if (d.ownerPost && (await hub(env).laptopAlive())) {
    await hub(env).pushDibi({ chat_id: d.chat, message_id: d.msg, ...(d.text ? { text: d.text } : { fail: d.fail || "" }) });
    return;
  }
  let text = d.text;
  if (text === undefined) {
    const owner = Number(env.TG_OWNER_ID);
    const balance = /balance|402/i.test(d.fail || "");
    // Soniox out of credit: only the owner hears about it (once an hour); everyone else gets a neutral message.
    if (balance && d.chat !== owner && (await hub(env).claimKey("sxbal" + Math.floor(Date.now() / 3600_000)))) {
      await dtg(env, "sendMessage", { chat_id: owner, text: "⚠️ اعتبار سونیکس تموم شده و دیبی برای مشتری‌ها کار نمی‌کنه. از console.soniox.com شارژش کن." });
    }
    text = d.chat === owner || !balance ? failText(d.fail || "")
      : "الان نتونستم تبدیلش کنم؛ چند دقیقه دیگه دوباره بفرست." + (d.paid ? " اعتبارت کم نشد." : "");
    if (d.paid && !balance) text += " اعتبارت کم نشد.";
  }
  // «📋 صورتجلسه» under transcripts long enough to be worth it. Not in Business chats: the other person would see
  // (and could press) the button there.
  let markup: unknown;
  if (d.text && !d.biz && d.text.length >= DIBI_NOTE_MIN) {
    const key = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    await hub(env).noteSave(key, { text: d.text, chat: d.chat, msg: d.msg, at: Date.now() });
    markup = dibiNoteButton(key);
  }
  await dibiSend(env, d.chat, d.msg, d.thread, text, d.biz || "", markup);
}

// ── دیبی minutes (2026-12-03, modelled on the Avaje app) ─────────────────────────────────────────────────────
// Transcript → «📋 صورتجلسه» → pick a template → GLM writes summary / decisions / next steps under its headings.
// Buttons: n:<key> = show templates, t:<key>:<tpl> = write it, t:<key>:x = back. Free (company GLM), no credit used.
const DIBI_NOTE_MIN = 300;
const dibiNoteButton = (key: string) => ({ inline_keyboard: [[{ text: "📋 صورتجلسه", callback_data: `n:${key}` }]] });
const DIBI_TPLS: Record<string, { label: string; heads: string }> = {
  m: { label: "🗂 جلسه", heads: "خلاصه‌ی جلسه\nتصمیم‌هایی که گرفته شد\nکارهای بعدی (هر کار با ☐، و اگر گفته شده: مسئول و مهلت)\nسؤال‌ها و موضوع‌های باز" },
  c: { label: "🎓 کلاس", heads: "موضوع\nنکته‌های اصلی به ترتیب درس\nتعریف‌ها و فرمول‌ها\nمثال‌ها\nتکلیف، مهلت‌ها و نکته‌های امتحانی" },
  i: { label: "🎤 مصاحبه", heads: "معرفی فرد\nسؤال‌ها و جواب‌های کلیدی\nنقطه‌های قوت\nنگرانی‌ها\nجمع‌بندی و قدم بعدی" },
  s: { label: "📞 تماس فروش", heads: "مشتری و نیازش\nاعتراض‌ها و نگرانی‌ها\nعددها و شرایطی که گفته شد\nتوافق‌ها\nقدم بعدی (هر کار با ☐)" },
};

function dibiTplKeyboard(key: string) {
  const b = (t: string) => ({ text: t === "u" ? "✏️ قالب من" : DIBI_TPLS[t].label, callback_data: `t:${key}:${t}` });
  return { inline_keyboard: [[b("m"), b("c")], [b("i"), b("s")], [b("u"), { text: "↩️ بستن", callback_data: `t:${key}:x` }]] };
}

async function dibiNoteCallback(env: Env, q: any) {
  const answer = (t = "", alert = false) => dtg(env, "answerCallbackQuery", { callback_query_id: q.id, text: t, show_alert: alert });
  const [act, key, tpl] = String(q.data || "").split(":");
  const msg = q.message;
  const note = await hub(env).noteGet(key);
  if (!note) {
    await answer("این متن دیگه پیش من نیست (فقط ۷ روز نگه می‌دارم). ویس رو دوباره بفرست.", true);
    if (msg) await dtg(env, "editMessageReplyMarkup", { chat_id: msg.chat.id, message_id: msg.message_id, reply_markup: { inline_keyboard: [] } });
    return;
  }
  const setMarkup = (rm: unknown) => msg && dtg(env, "editMessageReplyMarkup", { chat_id: msg.chat.id, message_id: msg.message_id, reply_markup: rm });
  if (act === "n") { await answer("قالب رو انتخاب کن"); await setMarkup(dibiTplKeyboard(key)); return; }
  if (tpl === "x") { await answer(); await setMarkup(dibiNoteButton(key)); return; }
  let heads = DIBI_TPLS[tpl]?.heads || "";
  if (tpl === "u") {
    heads = await hub(env).tplGet(q.from.id);
    if (!heads) {
      await answer("هنوز قالب خودت رو نساختی. تو پیوی دیبی بنویس:\n/template\nو بعدش تیترهات رو، هر کدوم یه خط.", true);
      return;
    }
  }
  if (!heads) { await answer(); return; }
  await answer("دارم می‌نویسم… ✍️");
  await setMarkup(dibiNoteButton(key));
  const thread = msg?.is_topic_message ? msg.message_thread_id : 0;
  await dtg(env, "sendChatAction", { chat_id: note.chat, ...(thread && { message_thread_id: thread }), action: "typing" });
  const out = await dibiMinutes(env, note.text, heads);
  await dibiReply(env, note.chat, msg?.message_id || note.msg, thread,
    out ? "📋 صورتجلسه\n\n" + out : "نتونستم صورتجلسه رو بنویسم، چند دقیقه دیگه دوباره دکمه رو بزن.");
}

async function dibiMinutes(env: Env, text: string, heads: string): Promise<string> {
  if (!env.HOOSH_AUTH_TOKEN) return "";
  try {
    const r = await fetch("https://claude.flearning.ir/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": env.HOOSH_AUTH_TOKEN, Authorization: `Bearer ${env.HOOSH_AUTH_TOKEN}`,
        "anthropic-version": "2023-06-01", "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "glm-5.3", max_tokens: 4000,
        system: "You turn transcripts of meetings, classes, interviews and calls into clean notes. Write in the transcript's " +
          "own language (usually Persian). Use EXACTLY the headings given by the user, in that order, each on its own line " +
          "followed by short lines starting with «• » (or «☐ » where the heading asks for it). Only facts from the transcript: " +
          "never invent names, numbers, owners or deadlines; if a heading has nothing in the transcript write «• چیزی گفته نشد». " +
          "Plain text for Telegram: no markdown, no bold, no tables, no intro or closing line.",
        messages: [{ role: "user", content: "تیترها:\n" + heads + "\n\nمتن پیاده‌شده:\n\n" + text.slice(0, 120_000) }],
      }),
      signal: AbortSignal.timeout(120_000),
    });
    const j = (await r.json()) as any;
    if (!r.ok) { console.error("dibi minutes", r.status, JSON.stringify(j).slice(0, 200)); return ""; }
    const out = (j.content || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("").trim();
    return out.replace(/\*\*/g, "").replace(/^#+\s*/gm, "");
  } catch (e) { console.error("dibi minutes", (e as Error).message); return ""; }
}

async function dibiTemplateCmd(env: Env, m: any, text: string) {
  const say = (t: string) => dibiReply(env, m.chat.id, m.message_id, 0, t);
  const arg = text.replace(/^\/template(@\w+)?/, "").trim();
  const h = hub(env);
  if (/^(حذف|پاک|delete|clear)$/i.test(arg)) { await h.tplSet(m.from.id, ""); await say("قالبت پاک شد 🗑"); return; }
  if (!arg) {
    const cur = await h.tplGet(m.from.id);
    await say((cur ? "✏️ قالب فعلی‌ات:\n" + cur + "\n\n" : "هنوز قالب خودت رو نساختی.\n\n")
      + "برای ساختن یا عوض کردنش بنویس /template و بعدش تیترهات رو، هر کدوم یه خط. مثلاً:\n"
      + "/template\nخلاصه\nمشکل‌های مشتری\nقول‌هایی که دادیم\nکارهای بعدی ☐\n\nپاک کردن: /template حذف");
    return;
  }
  const tpl = arg.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 15).map((s) => s.slice(0, 120)).join("\n");
  await h.tplSet(m.from.id, tpl);
  await say("✅ قالبت ذخیره شد:\n" + tpl + "\n\nزیر هر متن بلند: «📋 صورتجلسه» ← «✏️ قالب من».");
}

// Long transcripts (2026-11-17, owner): text that does not fit in ONE Telegram message (4096 chars) is sent as a
// .txt file replying to the voice, with a short summary as the caption (GLM via HooshCode). If the summary fails,
// the caption says so; the file always goes out. If the file upload fails, fall back to chunked messages.
const TG_MAX = 4096, CAPTION_MAX = 1024;
async function dibiSend(env: Env, chat: number, replyTo: number, thread: number, text: string, biz = "", markup?: unknown) {
  if (text.length <= TG_MAX) { await dibiReply(env, chat, replyTo, thread, text, biz, markup); return { mode: "text" }; }
  await dtg(env, "sendChatAction", { chat_id: chat, ...(thread && { message_thread_id: thread }), ...(biz && { business_connection_id: biz }), action: "upload_document" });
  const summary = await dibiSummary(env, text);
  let caption = "📄 متن کامل توی فایل.\n\n" + (summary ? "خلاصه:\n" + summary : "(خلاصه آماده نشد.)");
  let extra = "";
  if (caption.length > CAPTION_MAX) { extra = caption; caption = "📄 متن کامل توی فایل؛ خلاصه پیام بعدی."; }
  const stamp = new Date(Date.now() + 3.5 * 3600_000).toISOString().slice(0, 16).replace("T", "_").replace(":", "-");
  const fd = new FormData();
  fd.append("chat_id", String(chat));
  if (biz) fd.append("business_connection_id", biz);
  if (thread) fd.append("message_thread_id", String(thread));
  if (replyTo) fd.append("reply_parameters", JSON.stringify({ message_id: replyTo, allow_sending_without_reply: true }));
  fd.append("caption", caption);
  if (markup && !extra) fd.append("reply_markup", JSON.stringify(markup));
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
  if (!ok) { await dibiReply(env, chat, replyTo, thread, text, biz, markup); return { mode: "chunks", summary: !!summary }; }
  if (extra) await dibiReply(env, chat, replyTo, thread, extra, biz, markup);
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
