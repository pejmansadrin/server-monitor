const tokenPattern = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();
const api = Deno.env.get("SUPABASE_URL") + "/rest/v1/monitor_servers";
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const dbHeaders = {
  apikey: serviceKey,
  authorization: "Bearer " + serviceKey,
  "content-type": "application/json",
};

function reply(status: number, body: unknown) {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

async function tokenHash(token: string) {
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(token));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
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
  const { server_name, observed_at, cpu_percent, memory_percent, root_disk_percent } = report;
  if (
    typeof server_name !== "string" || !/^[a-zA-Z0-9._-]{1,255}$/.test(server_name) ||
    typeof observed_at !== "string" || observed_at.length > 40 ||
    !Number.isFinite(Date.parse(observed_at)) ||
    ![cpu_percent, memory_percent, root_disk_percent].every(
      (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100,
    )
  ) throw new Error("Invalid report");
  return { server_name, observed_at, cpu_percent, memory_percent, root_disk_percent };
}

Deno.serve(async (req: Request) => {
  const pull = req.method === "GET";
  if (!pull && req.method !== "POST") return reply(405, { error: "Use GET or POST" });
  const token = req.headers.get("authorization")?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  if (!token) return reply(401, { error: "Unauthorized" });

  try {
    const hash = await tokenHash(token);
    const tokenColumn = pull ? "operator_token_hash" : "push_token_hash";
    const columns = pull ? "id,pull_url,pull_token" : "id,canonical_id";
    const lookup = await fetch(api + "?" + tokenColumn + "=eq." + hash + "&select=" + columns, {
      headers: dbHeaders,
      signal: AbortSignal.timeout(5000),
    });
    if (!lookup.ok) throw new Error("Lookup failed");
    const [server] = await lookup.json();
    if (!server) return reply(401, { error: "Unauthorized" });

    let report;
    if (pull) {
      if (!server.pull_url || !tokenPattern.test(server.pull_token ?? "")) {
        return reply(409, { error: "Pull endpoint is not configured" });
      }
      try {
        // Only a database administrator can set this URL. Never follow redirects
        // or accept a destination supplied by the caller.
        const url = new URL(server.pull_url);
        if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid URL");
        const upstream = await fetch(url, {
          headers: { authorization: "Bearer " + server.pull_token },
          redirect: "error",
          signal: AbortSignal.timeout(8000),
        });
        if (!upstream.ok) throw new Error("Unsuccessful response");
        report = await readReport(upstream);
      } catch {
        return reply(502, { error: "Could not read the configured server endpoint" });
      }
    } else {
      try {
        report = await readReport(req);
      } catch {
        return reply(400, { error: "Invalid report" });
      }
    }

    const source = pull ? "pull" : "push";
    const recordedAt = new Date().toISOString();
    const target = server.canonical_id
      ? "id=eq." + server.canonical_id
      : "id=eq." + server.id + "&" + tokenColumn + "=eq." + hash;
    const update = await fetch(api + "?" + target + "&select=id", {
      method: "PATCH",
      headers: { ...dbHeaders, prefer: "return=representation" },
      body: JSON.stringify({
        ["last_" + source + "_at"]: recordedAt,
        ["last_" + source + "_report"]: report,
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!update.ok) throw new Error("Update failed");
    if (!(await update.json()).length) return reply(401, { error: "Unauthorized" });
    return reply(200, { source, recorded_at: recordedAt, report });
  } catch {
    return reply(503, { error: "Monitor storage is unavailable" });
  }
});
