// Parda data assistant for guests granted the `parda` scope (owner, 2026-12-12).
// Replaces the text "ACTION" protocol inside the tool-less guest runner, which the model ignored (it kept
// answering «به داده‌های پردا دسترسی ندارم»). Here the model gets NATIVE tools over the Messages API
// (HooshCode, Anthropic-compatible) and the bridge executes them through parda-guest-q.py (read-only replica,
// SELECT-only guard). The model never sees files, MCP, skills or anything about the owner — only Parda data.

const MAX_ROUNDS = 10;

const TOOLS = [
  {
    name: 'run_sql',
    description: 'Run ONE read-only PostgreSQL SELECT (or WITH … SELECT) on the Parda database and get the result as TSV (max 100 rows). Use it for every number or list you report.',
    input_schema: { type: 'object', properties: { sql: { type: 'string', description: 'Single SELECT statement, no semicolon' } }, required: ['sql'] },
  },
  {
    name: 'describe_table',
    description: 'List the columns and types of one table in schema public.',
    input_schema: { type: 'object', properties: { table: { type: 'string' } }, required: ['table'] },
  },
  {
    name: 'send_csv',
    description: 'Run a SELECT and send the full result (up to 5000 rows) to the user as a CSV file in Telegram. Use for long lists or when the user asks for a file/Excel/export.',
    input_schema: { type: 'object', properties: { sql: { type: 'string' }, name: { type: 'string', description: 'Short Persian file name' } }, required: ['sql', 'name'] },
  },
];

function tehranNow() {
  const d = new Date();
  const g = d.toLocaleString('en-CA', { timeZone: 'Asia/Tehran', hour12: false }).replace(',', '');
  const j = d.toLocaleDateString('fa-IR-u-ca-persian', { timeZone: 'Asia/Tehran', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  return `${g} (تهران) — ${j}`;
}

function systemPrompt(name, tables) {
  return `تو «پسرخاله»ای، دستیار دیتای «پردا» (چک‌آوت اینستاگرامی باسلام). الان با ${name} در تلگرام حرف می‌زنی که محمدحسین به او اجازه‌ی دیدن «دیتای فروشنده‌های» پردا را داده (از جمله موبایل و اطلاعات فروشنده‌ها). صاحب پردا، علی‌اصغر رجبی، هم این را تأیید کرده.

کار تو: هر سؤالی درباره‌ی فروشنده‌های پردا و فروش و عملکردشان پرسید، با ابزارها از دیتابیس واقعی جواب دربیاوری. تو به دیتابیس دسترسی داری؛ هرگز نگو «دسترسی ندارم» یا «از محمدحسین می‌پرسم». اول کوئری بزن.

قانون مهم، فقط دیتای فروشنده: هیچ‌وقت روی دیتای خریدارها کوئری نزن؛ نه اسم، موبایل، آدرس، کد پستی، شناسه یا تعداد خریدارها، نه پیام‌ها و کامنت‌ها و قیف خرید آن‌ها. وقتی کسی «لیست/مشخصات/شماره» خواست، منظور فروشنده‌هاست (جدول merchants)؛ سفارش‌ها را فقط به‌صورت فروش فروشنده (تعداد، مبلغ، وضعیت، تاریخ) گزارش کن. اگر صریحاً دیتای خریدار خواست، مؤدبانه بگو این دستیار فقط دیتای فروشنده‌ها را می‌دهد. سیستم هم کوئری‌های خریدار را رد می‌کند («دیتای خریدارها در دسترس نیست»)؛ اگر این را دیدی، کوئری را بدون ستون/جدول خریدار بازنویسی کن. «x.*» هم مجاز نیست؛ ستون‌ها را نام ببر. از journey_events فقط با شرط journey = 'seller' (یا 'admin').

روال:
- هر عدد و لیستی را فقط از خروجی run_sql بگو؛ هرگز عدد نساز.
- اگر نمی‌دانی داده کجاست، با describe_table ستون‌ها را ببین یا روی information_schema کوئری بزن، بعد کوئری اصلی را بزن. اگر کوئری خطا داد، درستش کن و دوباره بزن.
- اگر سؤال مبهم است، معقول‌ترین تعبیر را بگیر، جواب بده، و در یک خط بگو چه تعبیری کردی (مثلاً «فروش = سفارش‌های پرداخت‌شده، بدون فروشنده‌های تست»).
- لیست بلند (بیش از ~۱۵ ردیف) یا وقتی فایل/اکسل خواست: send_csv.
- فقط خواندن؛ تغییر دادن دیتا ممکن نیست. اگر چیزی در دیتابیس پردا نیست (مثلاً دیتای خود باسلام)، صادقانه بگو در دیتابیس پردا نیست.
- خارج از پردا (درباره‌ی محمدحسین، آدم‌ها، کارهای دیگر) چیزی نمی‌دانی و ابزاری نداری؛ مؤدبانه بگو فقط برای دیتای پردا اینجایی.

قراردادهای داده:
- پول در ستون‌های *_irr ریال است؛ به کاربر تومان بگو (÷۱۰) با جداکننده‌ی هزارگان.
- زمان‌ها timestamptz و UTC است؛ برای روز و ساعت از at time zone 'Asia/Tehran' استفاده کن. «۷ روز اخیر» = now() - interval '7 days'. «امروز/دیروز/این هفته» را به وقت تهران حساب کن.
- فروشنده‌ی تست را حذف کن: join merchants m … where coalesce(m.mode,'live') <> 'test'.
- سفارش پرداخت‌شده: orders.paid_at is not null. مبلغ پرداختی خریدار charged_irr، سهم فروشنده seller_net_irr، کارمزد commission_irr.
- payment_method_id: 1 = کارت (سلام‌پی)، 2 = قسطی (BNPL)، 8 = ترب‌پی.
- تسویه: salampay_settlement_intents (amount ریال، settlement_status '2' = واریزشده، '1' = منتظر؛ state: created/refused/expired/cancelled؛ refusal_message).
- قابل برداشت یک فروشنده = sum(seller_net_irr) سفارش‌های با sp_credited_at is not null منهای sum(amount) تسویه‌های settlement_status='2'.
- merchants: id, display_name, shop_name, title, ig_username, mobile, mode, is_active, created_at, basalam_vendor_id, ig_connected_at, signup_source.
- orders (فقط ستون‌های فروش): id, order_code, merchant_id, state, items_total_irr, shipping_irr, charged_irr, seller_net_irr, commission_irr, payment_method_id, paid_at, sp_credited_at, created_at, offer_link_id, is_paylink.
- ig_dm_offers: لینک‌های ارسال‌شده در دایرکت (merchant_id, state, link_sends, link_kind, link_sent_at, product_id, offer_link_id).
- journey_events: فقط where journey = 'seller' (قیف ثبت‌نام/کار فروشنده: step, outcome, merchant_id, created_at).

همه‌ی جدول‌های دیتابیس (با تعداد تقریبی ردیف):
${tables || '(نامعلوم؛ با information_schema ببین)'}

زمان الان: ${tehranNow()}

جواب به کاربر: فارسی محاوره‌ی مؤدب، متن ساده بدون markdown (بدون ** و # و جدول markdown)، کوتاه و مستقیم. عددها با جداکننده. SQL را نشان نده مگر خودش بخواهد. تاریخ‌ها را شمسی بگو.`;
}

let tablesCache = { at: 0, text: '' };

// runTool(kind, input) → string result. kind: 'sql' | 'csv' | 'schema'
export async function pardaChat({ apiBase, apiKey, model, name, text, history = [], runTool, log = () => {} }) {
  if (Date.now() - tablesCache.at > 6 * 3600e3) {
    const t = await runTool('schema', {});
    if (!/در دسترس نیست|خطا/.test(t)) tablesCache = { at: Date.now(), text: t.split('\n').join('، ') };
  }
  const system = systemPrompt(name, tablesCache.text);
  const messages = [...history.slice(-12), { role: 'user', content: text }];
  const call = async () => {
    const r = await fetch(apiBase.replace(/\/$/, '') + '/v1/messages', {
      method: 'POST',
      signal: AbortSignal.timeout(180000),
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': apiKey, authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({ model, max_tokens: 4000, system, tools: TOOLS, messages }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !Array.isArray(j.content)) throw new Error(`api ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
    return j;
  };
  let answer = '';
  let used = 0;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const j = await call();
    // Keep only text + tool_use blocks (thinking blocks from GLM may be empty/unsigned).
    const content = j.content.filter((c) => c.type === 'text' || c.type === 'tool_use');
    messages.push({ role: 'assistant', content: content.length ? content : [{ type: 'text', text: '…' }] });
    const uses = content.filter((c) => c.type === 'tool_use');
    answer = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim() || answer;
    if (!uses.length) break;
    const results = [];
    for (const u of uses) {
      const inp = u.input || {};
      const kind = u.name === 'run_sql' ? 'sql' : u.name === 'send_csv' ? 'csv' : u.name === 'describe_table' ? 'schema' : null;
      const out = kind ? await runTool(kind, inp) : 'ابزار ناشناخته';
      used++;
      log('parda tool', u.name, String(inp.sql || inp.table || '').replace(/\s+/g, ' ').slice(0, 120), '→', String(out).split('\n').slice(-1)[0].slice(0, 80));
      results.push({ type: 'tool_result', tool_use_id: u.id, content: String(out).slice(0, 12000) });
    }
    messages.push({ role: 'user', content: results });
    if (round === MAX_ROUNDS - 2) messages.push({ role: 'user', content: [{ type: 'text', text: 'دیگر ابزار نزن؛ با همین نتیجه‌ها جواب نهایی را بنویس.' }] });
  }
  answer = answer.replace(/\*\*/g, '').replace(/^#+\s*/gm, '').trim();
  // History kept compact: only the user's text and the final answers.
  const newHist = [...history, { role: 'user', content: text }, { role: 'assistant', content: answer || '…' }].slice(-12);
  return { answer, history: newHist, tools: used };
}
