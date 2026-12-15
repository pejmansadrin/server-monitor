import type { Card } from "./card.ts";
import QRCode from "npm:qrcode@1.5.4";
const token = Deno.env.get("TELEGRAM_BOT_TOKEN");
const project = Deno.env.get("SUPABASE_URL");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const username = "ali_gate_or_bot";
const database = project + "/rest/v1/monitor_servers";
const dbHeaders = { apikey: serviceKey, authorization: "Bearer " + serviceKey };

function json(status: number, body: unknown) {
  return Response.json(body, { status });
}

async function sha256(value: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function telegram(
  method: string,
  params: Record<string, unknown> | FormData = {},
) {
  const upload = params instanceof FormData;
  const response = await fetch(
    "https://api.telegram.org/bot" + token + "/" + method,
    {
      method: "POST",
      headers: upload ? undefined : { "content-type": "application/json" },
      body: upload ? params : JSON.stringify(params),
      signal: AbortSignal.timeout(8000),
    },
  );
  const result = await response.json();
  if (!result.ok && result.description?.includes("message is not modified")) {
    return;
  }
  if (response.status === 403) return;
  if (!response.ok || !result.ok) {
    throw new Error("Telegram rejected " + method);
  }
  return result.result;
}

type Values = Record<string, unknown>;
async function db(path: string, method = "GET", data?: Values) {
  const response = await fetch(project + "/rest/v1/" + path, {
    method,
    headers: {
      ...dbHeaders,
      "content-type": "application/json",
      prefer: "return=representation",
    },
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error("Database error " + response.status);
  return response.json();
}

function plain(body: string, status = 200) {
  return new Response(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "content-type": "text/plain; charset=utf-8",
    },
  });
}

function terminalQR(url: string) {
  const grid = QRCode.create(url, { errorCorrectionLevel: "M" }).modules;
  const pixel = (y: number, x: number) =>
    y >= 0 && x >= 0 && y < grid.size && x < grid.size && grid.get(y, x)
      ? 1
      : 0;
  const lines = [];
  for (let y = -4; y < grid.size + 4; y += 2) {
    let row = "\x1b[30;107m";
    for (let x = -4; x < grid.size + 4; x++) {
      row += " ▀▄█"[pixel(y, x) + 2 * pixel(y + 1, x)];
    }
    lines.push(row + "\x1b[0m");
  }
  return lines.join("\n");
}

async function manage(request: Request, action: string) {
  const key = request.headers.get("authorization")?.match(
    /^Bearer ([a-f0-9]{64})$/,
  )?.[1];
  if (!key) return plain("Missing server key", 401);
  const hash = await sha256(key);
  const params = new URL(request.url).searchParams;
  if (action === "invite") {
    const label = params.get("label") ?? "";
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(label)) {
      return plain("Invalid name", 400);
    }
    const code = crypto.randomUUID().replaceAll("-", "");
    const url = "https://t.me/" + username + "?start=" + code;
    const qr = terminalQR(url);
    const id = await db("rpc/monitor_invite", "POST", {
      p_key: hash,
      p_label: label,
      p_hash: await sha256(code),
    });
    if (!id) {
      return plain("Invitation limit reached. Try again in 10 minutes.", 429);
    }
    return plain(
      [qr, url, "/start " + code, "One user · valid for 10 minutes"].join(
        "\n",
      ) + "\n",
    );
  }
  const [row] = await db(
    "monitor_servers?push_token_hash=eq." + hash + "&select=id,canonical_id",
  );
  if (!row) return plain("Create an invitation first.", 404);
  const id = row.canonical_id ?? row.id;
  const filter = "monitor_members?server_id=eq." + id;
  if (action === "members") {
    const members = await db(filter + "&select=chat_id,alias&order=chat_id");
    return plain(
      members.map((m: { chat_id: number; alias: string }) =>
        m.chat_id + "   " + (m.alias || "private")
      ).join("\n") || "No members yet.",
    );
  }
  const chat = params.get("chat") ?? "";
  if (action !== "remove" || !/^[1-9][0-9]{0,15}$/.test(chat)) {
    return plain("Invalid request", 400);
  }
  const removed = await db(
    filter + "&chat_id=eq." + chat + "&select=chat_id",
    "DELETE",
  );
  return plain(removed.length ? "Access removed." : "Member not found.");
}

async function readReport(source: Request | Response) {
  const reader = source.body?.getReader();
  if (!reader) throw new Error("Missing report");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let contents = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > 4096) throw new Error("Report exceeds size limit");
      contents += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const report = JSON.parse(contents + decoder.decode());
  const {
    server_name,
    observed_at,
    cpu_percent,
    memory_percent,
    root_disk_percent,
  } = report;
  if (
    typeof server_name !== "string" ||
    !/^[a-zA-Z0-9._-]{1,255}$/.test(server_name) ||
    typeof observed_at !== "string" || observed_at.length > 40 ||
    !Number.isFinite(Date.parse(observed_at)) ||
    ![cpu_percent, memory_percent, root_disk_percent].every(
      (value) =>
        typeof value === "number" && Number.isFinite(value) && value >= 0 &&
        value <= 100,
    )
  ) throw new Error("Invalid report");
  return {
    server_name,
    observed_at,
    cpu_percent,
    memory_percent,
    root_disk_percent,
  };
}

type ServerInfo = {
  label: string;
  pull_url: string | null;
  pull_token: string | null;
  last_push_at: string | null;
  last_pull_at: string | null;
  last_pull_report: Values | null;
  last_push_report: Values | null;
};
type Member = {
  server_id: string;
  server: ServerInfo;
  favorite: boolean;
  compact: boolean;
  threshold: number;
  tehran: boolean;
  cpu: boolean;
  memory: boolean;
  disk: boolean;
};
type Button = { text: string; callback_data: string };
type Panel = { text: string; rows: Button[][]; card?: Card; caption?: string };
const button = (text: string, callback_data: string) => ({
  text,
  callback_data,
});
const metrics = [["cpu", "CPU", "cpu_percent"], [
  "memory",
  "RAM",
  "memory_percent",
], ["disk", "دیسک", "root_disk_percent"]] as const;
const settings = ["cpu", "memory", "disk", "compact", "tehran", "favorite"];

function memberPath(chat: number, id: string) {
  return "monitor_members?chat_id=eq." + chat + "&server_id=eq." + id;
}

async function list(chat: number, page = 0): Promise<Panel> {
  const members: Member[] = await db(
    "monitor_members?chat_id=eq." + chat +
      "&select=server_id,favorite,server:monitor_servers(label)&order=favorite.desc,server_id&limit=9&offset=" +
      (8 * page),
  );
  const rows = members.slice(0, 8).map(
    (m) => [
      button(
        (m.favorite ? "⭐ " : "🖥 ") + m.server.label + " · " +
          m.server_id.slice(0, 5),
        "view:" + m.server_id,
      ),
    ],
  );
  const nav = [];
  if (page > 0) nav.push(button("قبلی", "list:" + (page - 1)));
  if (members.length > 8) nav.push(button("بعدی", "list:" + (page + 1)));
  if (nav.length) rows.push(nav);
  rows.push([button("➕ اتصال سرور", "help"), button("🔄 بازخوانی", "list")]);
  return {
    text: members.length
      ? "سرورهای من\nبرای دیدن گزارش یک سرور رو انتخاب کن."
      : "هنوز سروری در این صفحه نداری. برای شروع روی «اتصال سرور» بزن.",
    rows,
  };
}

async function refresh(m: Member) {
  const server = m.server;
  if (!server.pull_url || !server.pull_token) return "";
  try {
    const url = new URL(server.pull_url);
    if (url.protocol !== "https:" || url.username || url.password) {
      throw new Error("Invalid URL");
    }
    const upstream = await fetch(url, {
      headers: { authorization: "Bearer " + server.pull_token },
      redirect: "error",
      signal: AbortSignal.timeout(6000),
    });
    if (!upstream.ok) throw new Error("Upstream failed");
    const report = await readReport(upstream);
    const at = new Date().toISOString();
    await db("monitor_servers?id=eq." + m.server_id + "&select=id", "PATCH", {
      last_pull_report: report,
      last_pull_at: at,
    });
    server.last_pull_report = report;
    server.last_pull_at = at;
    return "";
  } catch {
    return "⚠️ دریافت زنده ناموفق بود. آخرین وضعیت ذخیره‌شده را می‌بینی.\n";
  }
}

function snapshot(m: Member): Card | undefined {
  const s = m.server;
  const push = Date.parse(s.last_push_at ?? "") || 0;
  const pull = Date.parse(s.last_pull_at ?? "") || 0;
  const data = pull > push ? s.last_pull_report : s.last_push_report;
  if (!data) return;
  const time = Math.max(push, pull);
  const stamp = new Date(time).toLocaleString("en-GB", {
    timeZone: m.tehran ? "Asia/Tehran" : "UTC",
    hour12: false,
  }).replace(",", "");
  const values: Card["values"] = [];
  for (const [key, label, field] of metrics) {
    const value = data[field];
    if (m[key] && typeof value === "number" && value >= 0 && value <= 100) {
      values.push({ name: label === "دیسک" ? "DISK" : label, value });
    }
  }
  return {
    label: s.label,
    threshold: m.threshold,
    source: pull > push ? "HTTPS" : "PUSH",
    stamp,
    tehran: m.tehran,
    stale: Date.now() - time > 180000,
    values,
  };
}

function report(card: Card | undefined, compact: boolean) {
  if (!card) {
    return "هنوز گزارشی دریافت نشده. در منوی سرور ارسال گزارش رو فعال کن.";
  }
  const lines = card.values.map(({ name, value }) => {
    const filled = Math.round(value / 10);
    const bar = compact
      ? ""
      : "  " + "▰".repeat(filled) + "▱".repeat(10 - filled);
    const label = name === "DISK" ? "دیسک" : name;
    return (value >= card.threshold ? "🟠 " : "") + label + " " + value + "%" +
      bar;
  });
  const stale = card.stale ? "⚠️ گزارش بیش از ۳ دقیقه قدمت دارد.\n" : "";
  return stale +
    (lines.join(compact ? "  |  " : "\n") || "نمایش همه شاخص‌ها خاموشه.") +
    "\n\n" + (card.source === "HTTPS" ? "HTTPS" : "ارسال سرور") + " · " +
    card.stamp + (card.tehran ? " تهران" : " UTC");
}

function preferences(m: Member): Panel {
  const id = m.server_id;
  const toggle = (
    key: "cpu" | "memory" | "disk" | "compact" | "tehran" | "favorite",
    title: string,
  ) =>
    button(
      (m[key] ? "✅ " : "▫️ ") + title,
      key + ":" + id + ":" + (m[key] ? 0 : 1),
    );
  return {
    text: "⚙️ " + m.server.label +
      "\nتنظیمات فقط برای گزارش‌های خودت روی این سروره. شاخص‌های برابر یا بالاتر از حد انتخابی با 🟠 نمایش داده می‌شن.",
    rows: [
      metrics.map(([key, label]) => toggle(key, label)),
      [toggle("compact", "پیش‌فرض متنی"), toggle("favorite", "ستاره‌دار")],
      [button(
        m.tehran ? "🕓 تهران ← تغییر به UTC" : "🕓 UTC ← تغییر به تهران",
        "tehran:" + id + ":" + (m.tehran ? 0 : 1),
      )],
      [70, 80, 85, 90, 95].map((n) =>
        button(
          (n === m.threshold ? "✓ " : "") + n + "%",
          "threshold:" + id + ":" + n,
        )
      ),
      [button("قطع اتصال من", "leave:" + id)],
      [button("گزارش", "view:" + id), button("سرورهای من", "list")],
    ],
  };
}

async function panel(chat: number, cmd: string): Promise<Panel> {
  const [action, id, value] = cmd.split(":");
  if (action === "help") {
    return {
      text:
        "در ترمینال سرور منوی Server Monitor رو اجرا کن و گزینه ۱ رو بزن. QR رو اسکن کن و Start بزن یا خط کامل /start همراه کد رو همین‌جا بفرست. برای هر نفر یک دعوت جدا بساز.\n\nراهنمای نصب\nhttps://github.com/pejmansadrin/server-monitor/blob/main/USER_GUIDE.md",
      rows: [[button("سرورهای من", "list")]],
    };
  }
  if (action === "list") {
    return list(chat, id && /^\d{1,5}$/.test(id) ? Number(id) : 0);
  }
  if (!id || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) {
    return list(chat);
  }
  const path = memberPath(chat, id);
  if (action === "unlink") {
    await db(path + "&select=server_id", "DELETE");
    return list(chat);
  }
  let edit: Values | undefined;
  if (settings.includes(action) && (value === "0" || value === "1")) {
    edit = { [action]: value === "1" };
  }
  if (action === "threshold" && [70, 80, 85, 90, 95].includes(Number(value))) {
    edit = { threshold: Number(value) };
  }
  if (edit) await db(path + "&select=server_id", "PATCH", edit);
  const [member]: Member[] = await db(
    path +
      "&select=*,server:monitor_servers(label,pull_url,pull_token,last_push_at,last_pull_at,last_push_report,last_pull_report)",
  );
  if (!member) {
    return {
      text: "به این سرور دسترسی نداری.",
      rows: [[button("سرورهای من", "list")]],
    };
  }
  if (action === "leave") {
    return {
      text: "اتصال خودت به " + member.server.label +
        " قطع بشه؟ برای برگشت به دعوت تازه نیاز داری.",
      rows: [[
        button("بله، قطع کن", "unlink:" + id),
        button("انصراف", "prefs:" + id),
      ]],
    };
  }
  if (edit || action === "prefs") return preferences(member);
  const notice = action === "live" ? await refresh(member) : "";
  const data = snapshot(member);
  const graphical = action === "photo" ||
    (action !== "text" && !member.compact);
  const card = graphical && data?.values.length ? data : undefined;
  const switchFormat = data?.values.length
    ? [[
      card
        ? button("📝 نسخهٔ متنی", "text:" + id)
        : button("📊 نسخهٔ تصویری", "photo:" + id),
    ]]
    : [];
  return {
    card,
    caption: notice + "🖥 " + member.server.label + " · " + id.slice(0, 5),
    text: "🖥 " + member.server.label + "\n\n" + notice +
      report(data, member.compact),
    rows: [
      [
        button(
          member.server.pull_url ? "🔄 گزارش زنده" : "🔄 آخرین گزارش",
          "live:" + id,
        ),
        button("⚙️ تنظیمات من", "prefs:" + id),
      ],
      ...switchFormat,
      [button("🗂 سرورهای من", "list"), button("➕ اتصال سرور", "help")],
    ],
  };
}

async function deliver(
  chat: number,
  screen: Panel,
  notice: string,
  previous?: { message_id: number; photo?: unknown[] },
) {
  const markup = { inline_keyboard: screen.rows };
  if (screen.card) {
    try {
      const { renderCard } = await import("./card.ts");
      const png = renderCard(screen.card);
      const form = new FormData();
      form.set("chat_id", String(chat));
      form.set("reply_markup", JSON.stringify(markup));
      form.set(
        "photo",
        new Blob([new Uint8Array(png)], { type: "image/png" }),
        "status.png",
      );
      const caption = notice + screen.caption;
      if (previous) {
        form.set("message_id", String(previous.message_id));
        form.set(
          "media",
          JSON.stringify({ type: "photo", media: "attach://photo", caption }),
        );
        await telegram("editMessageMedia", form);
      } else {
        form.set("caption", caption);
        await telegram("sendPhoto", form);
      }
      return;
    } catch {
      console.warn("Photo delivery failed, using the text report");
      markup.inline_keyboard = screen.rows.map((row) =>
        row.map((b) =>
          b.callback_data.startsWith("text:")
            ? button(
              "📊 دریافت تصویر",
              b.callback_data.replace("text:", "photo:"),
            )
            : b
        )
      );
    }
  }
  // Telegram text edits can only target text messages.
  const edit = previous && !previous.photo;
  await telegram(edit ? "editMessageText" : "sendMessage", {
    chat_id: chat,
    message_id: edit ? previous.message_id : undefined,
    text: notice + screen.text,
    reply_markup: markup,
    link_preview_options: { is_disabled: true },
  });
}

async function handleUpdate(update: any) {
  const callback = update?.callback_query;
  const message = callback?.message ?? update?.message;
  const chat = message?.chat?.id;
  if (message?.chat?.type !== "private" || !Number.isSafeInteger(chat)) return;
  if (callback && callback.from?.id !== chat) return;
  if (callback) {
    await telegram("answerCallbackQuery", { callback_query_id: callback.id })
      .catch(() => {});
  }
  const input = message.text?.trim() ?? "";
  const code = callback
    ? null
    : input.match(/^\/start(?:@ali_gate_or_bot)?\s+([a-f0-9]{32})$/)?.[1];
  let cmd = callback?.data ?? (input === "/help" ? "help" : "list");
  let notice = "";
  if (code) {
    const name = message.from?.username ?? "";
    const id = await db("rpc/monitor_join", "POST", {
      p_hash: await sha256(code),
      p_chat: chat,
      p_alias: /^[a-zA-Z0-9_]{1,32}$/.test(name) ? "@" + name : "",
    });
    notice = id
      ? "✅ سرور به حسابت وصل شد.\n"
      : "دعوت مصرف شده یا منقضی شده. از منوی سرور دعوت تازه بگیر.\n";
    if (id) cmd = "live:" + id;
  }
  if (!callback && !code && input === "/status") {
    const members = await db(
      "monitor_members?chat_id=eq." + chat + "&select=server_id&limit=2",
    );
    if (members.length === 1) cmd = "live:" + members[0].server_id;
  }
  const screen = await panel(chat, cmd);
  await deliver(chat, screen, notice, callback?.message);
}
Deno.serve(async (request: Request) => {
  if (request.method !== "POST") return json(405, { error: "Use POST" });
  if (!token || !project) return json(503, { error: "Bot is not configured" });
  const webhookSecret = await sha256("telegram-monitor:webhook:" + token);

  try {
    const path = new URL(request.url).pathname;
    const action = path.split("/").pop() ?? "";
    if (["invite", "members", "remove"].includes(action)) {
      return await manage(request, action);
    }
    if (path.endsWith("/enroll")) {
      const reader = request.body?.getReader();
      if (!reader) return json(400, { error: "Missing enrollment" });
      let payload = "";
      let size = 0;
      try {
        const decoder = new TextDecoder();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > 512) {
            return json(413, { error: "Enrollment is too large" });
          }
          payload += decoder.decode(value, { stream: true });
        }
        payload += decoder.decode();
      } finally {
        await reader.cancel().catch(() => {});
      }
      let data;
      try {
        data = JSON.parse(payload);
      } catch {
        return json(400, { error: "Invalid enrollment" });
      }
      if (
        !data || typeof data.label !== "string" ||
        !/^[a-zA-Z0-9._-]{1,64}$/.test(data.label) ||
        typeof data.push_hash !== "string" ||
        !/^[a-f0-9]{64}$/.test(data.push_hash) ||
        typeof data.pair_hash !== "string" ||
        !/^[a-f0-9]{64}$/.test(data.pair_hash)
      ) {
        return json(400, { error: "Invalid enrollment" });
      }
      const stored = await fetch(project + "/rest/v1/rpc/monitor_enroll", {
        method: "POST",
        headers: { ...dbHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          p_label: data.label,
          p_push_hash: data.push_hash,
          p_pair_hash: data.pair_hash,
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (!stored.ok) return json(503, { error: "Could not enroll" });
      return await stored.json()
        ? json(201, { ok: true })
        : json(429, { error: "Enrollment unavailable" });
    }
    const pair = path.endsWith("/pair");
    if (pair || path.endsWith("/register")) {
      const operator = request.headers.get("authorization")?.match(
        /^Bearer ([a-f0-9]{64})$/,
      )?.[1];
      if (!operator) return json(401, { error: "Unauthorized" });
      const hash = await sha256(operator);
      const filter = "label=eq.zilber-primary&operator_token_hash=eq." + hash;
      const lookup = await fetch(database + "?" + filter + "&select=id", {
        headers: dbHeaders,
        signal: AbortSignal.timeout(5000),
      });
      if (!lookup.ok) return json(503, { error: "Could not verify operator" });
      if (!(await lookup.json()).length) {
        return json(401, { error: "Unauthorized" });
      }
      if (pair) {
        const code = crypto.randomUUID().replaceAll("-", "");
        const expiry = new Date(Date.now() + 10 * 60_000).toISOString();
        const [server] = await db("monitor_servers?" + filter + "&select=id");
        await db("monitor_invites?select=server_id", "POST", {
          hash: await sha256(code),
          server_id: server.id,
          expires_at: expiry,
        });
        return json(200, {
          url: "https://t.me/" + username + "?start=" + code,
          expires_at: expiry,
        });
      }

      const bot = await telegram("getMe");
      if (bot.username?.toLowerCase() !== username) {
        return json(409, { error: "Unexpected bot account" });
      }
      const url = project + "/functions/v1/telegram-monitor";
      const current = await telegram("getWebhookInfo");
      if (current.url && current.url !== url) {
        return json(409, { error: "The bot already has a different webhook" });
      }
      await telegram("setWebhook", {
        url,
        secret_token: webhookSecret,
        allowed_updates: ["message", "callback_query"],
      });
      await telegram("setMyCommands", {
        commands: [{ command: "start", description: "منوی اصلی" }, {
          command: "status",
          description: "وضعیت سرورهای من",
        }, { command: "help", description: "راهنمای اتصال" }],
      });
      const info = await telegram("getWebhookInfo");
      return json(info.url === url ? 200 : 502, {
        bot: bot.username,
        webhook: info.url,
        updates: info.allowed_updates,
      });
    }

    if (
      request.headers.get("x-telegram-bot-api-secret-token") !== webhookSecret
    ) {
      return json(401, { error: "Unauthorized" });
    }
    let update;
    try {
      update = await request.json();
    } catch {
      return json(400, { error: "Invalid Telegram update" });
    }
    await handleUpdate(update);
    return json(200, { ok: true });
  } catch {
    return json(502, { error: "Telegram integration request failed" });
  }
});
