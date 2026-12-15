const token = Deno.env.get("TELEGRAM_BOT_TOKEN");
const project = Deno.env.get("SUPABASE_URL");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const username = "ali_gate_or_bot";
const database = project + "/rest/v1/monitor_servers";
const dbHeaders = { apikey: serviceKey, authorization: "Bearer " + serviceKey };

function patch(query: string, values: Record<string, unknown>) {
  return fetch(database + "?" + query + "&select=label", {
    method: "PATCH",
    headers: { ...dbHeaders, "content-type": "application/json", prefer: "return=representation" },
    body: JSON.stringify(values),
    signal: AbortSignal.timeout(5000),
  });
}

function json(status: number, body: unknown) {
  return Response.json(body, { status });
}

async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function telegram(method: string, params: Record<string, unknown> = {}) {
  const response = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(8000),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error("Telegram rejected " + method);
  return result.result;
}

function reportText(report: Record<string, unknown>) {
  return "CPU " + report.cpu_percent + "% | RAM " + report.memory_percent +
    "% | دیسک " + report.root_disk_percent + "%\nزمان گزارش: " + report.observed_at;
}

Deno.serve(async (request: Request) => {
  if (request.method !== "POST") return json(405, { error: "Use POST" });
  if (!token || !project) return json(503, { error: "Bot is not configured" });
  const webhookSecret = await sha256("telegram-monitor:webhook:" + token);

  try {
    const path = new URL(request.url).pathname;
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
          if (size > 512) return json(413, { error: "Enrollment is too large" });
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
      if (!data || typeof data.label !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(data.label) ||
          typeof data.push_hash !== "string" || !/^[a-f0-9]{64}$/.test(data.push_hash) ||
          typeof data.pair_hash !== "string" || !/^[a-f0-9]{64}$/.test(data.pair_hash)) {
        return json(400, { error: "Invalid enrollment" });
      }
      const stored = await fetch(project + "/rest/v1/rpc/monitor_enroll", {
        method: "POST",
        headers: { ...dbHeaders, "content-type": "application/json" },
        body: JSON.stringify({ p_label: data.label, p_push_hash: data.push_hash, p_pair_hash: data.pair_hash }),
        signal: AbortSignal.timeout(5000),
      });
      if (!stored.ok) return json(503, { error: "Could not enroll" });
      return await stored.json() ? json(201, { ok: true }) : json(429, { error: "Enrollment unavailable" });
    }
    const pair = path.endsWith("/pair");
    if (pair || path.endsWith("/register")) {
      const operator = request.headers.get("authorization")?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
      if (!operator) return json(401, { error: "Unauthorized" });
      const hash = await sha256(operator);
      const filter = "label=eq.zilber-primary&operator_token_hash=eq." + hash;
      const lookup = await fetch(database + "?" + filter + "&select=id", {
        headers: dbHeaders,
        signal: AbortSignal.timeout(5000),
      });
      if (!lookup.ok) return json(503, { error: "Could not verify operator" });
      if (!(await lookup.json()).length) return json(401, { error: "Unauthorized" });
      if (pair) {
        const code = crypto.randomUUID().replaceAll("-", "");
        const expiry = new Date(Date.now() + 10 * 60_000).toISOString();
        const stored = await patch(filter + "&telegram_chat_id=is.null", {
          telegram_pair_hash: await sha256(code),
          telegram_pair_expires_at: expiry,
        });
        if (!stored.ok) return json(503, { error: "Could not save pairing" });
        if (!(await stored.json()).length) return json(409, { error: "Server already paired" });
        return json(200, { url: "https://t.me/" + username + "?start=" + code, expires_at: expiry });
      }

      const bot = await telegram("getMe");
      if (bot.username?.toLowerCase() !== username) return json(409, { error: "Unexpected bot account" });
      const url = project + "/functions/v1/telegram-monitor";
      const current = await telegram("getWebhookInfo");
      if (current.url && current.url !== url) {
        return json(409, { error: "The bot already has a different webhook", existing_url: current.url });
      }
      await telegram("setWebhook", { url, secret_token: webhookSecret, allowed_updates: ["message"] });
      const info = await telegram("getWebhookInfo");
      return json(info.url === url ? 200 : 502, { bot: bot.username, webhook: info.url });
    }

    if (request.headers.get("x-telegram-bot-api-secret-token") !== webhookSecret) {
      return json(401, { error: "Unauthorized" });
    }
    let update;
    try {
      update = await request.json();
    } catch {
      return json(400, { error: "Invalid Telegram update" });
    }
    const message = update?.message;
    if (message?.chat?.type === "private" && Number.isSafeInteger(message.chat.id) &&
        typeof message.text === "string" && /^\/start(?:\s|$)/.test(message.text)) {
      const code = message.text.trim().match(/^\/start ([a-f0-9]{32})$/)?.[1];
      let text = "ربات مانیتورینگ فعال است. برای اتصال سرور، از لینک ثبت سرور استفاده کنید.";
      if (code) {
        const filter = "telegram_chat_id=is.null&telegram_pair_hash=eq." + await sha256(code) +
          "&telegram_pair_expires_at=gt." + encodeURIComponent(new Date().toISOString());
        const linked = await patch(filter, {
          telegram_chat_id: message.chat.id,
          telegram_pair_hash: null,
          telegram_pair_expires_at: null,
        });
        if (!linked.ok) throw new Error("Could not save chat");
        const [server] = await linked.json();
        text = server ? "سرور «" + server.label + "» به این گفتگو وصل شد."
          : "لینک ثبت منقضی شده یا قبلاً استفاده شده است.";
        if (server) text += "\nبرای دیدن آخرین گزارش، /status را بفرستید.";
      }
      await telegram("sendMessage", {
        chat_id: message.chat.id,
        text,
      });
    }
    if (message?.chat?.type === "private" && Number.isSafeInteger(message.chat.id) &&
        typeof message.text === "string" && message.text.trim() === "/status") {
      const lookup = await fetch(database + "?telegram_chat_id=eq." + message.chat.id +
        "&select=label,last_push_report,last_pull_report,last_push_at,last_pull_at", {
        headers: dbHeaders,
        signal: AbortSignal.timeout(5000),
      });
      if (!lookup.ok) throw new Error("Could not read server status");
      const servers = await lookup.json();
      const entries = servers.map((server: Record<string, any>) => {
        const lastPush = Date.parse(server.last_push_at ?? "") || 0;
        const lastPull = Date.parse(server.last_pull_at ?? "") || 0;
        const report = lastPull >= lastPush ? server.last_pull_report : server.last_push_report;
        return server.label + "\n" + (report ? reportText(report) : "هنوز گزارشی ثبت نشده است.");
      });
      await telegram("sendMessage", {
        chat_id: message.chat.id,
        text: entries.join("\n\n") || "هنوز سروری به این گفتگو وصل نشده است.",
      });
    }
    return json(200, { ok: true });
  } catch {
    return json(502, { error: "Telegram integration request failed" });
  }
});

