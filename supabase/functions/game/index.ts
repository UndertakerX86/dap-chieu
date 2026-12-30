// HTTP entry point. All rules and checks are in game.js, which tests run against a stand-in database.
import { makeGame } from "./game.js";

const SITES = ["https://undertakerx86.github.io", "http://localhost:3000"];
const url = Deno.env.get("SUPABASE_URL")!, key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

async function db(fn: string, args: Record<string, unknown> = {}) {
  const r = await fetch(`${url}/rest/v1/rpc/${fn}`, {
    method: "POST", body: JSON.stringify(args),
    headers: { apikey: key, authorization: `Bearer ${key}`, "content-type": "application/json" },
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${fn}: ${text}`);
  return text ? JSON.parse(text) : null;
}
const handle = makeGame(db);

Deno.serve(async (req) => {
  const origin = req.headers.get("origin") ?? "";
  const headers = {
    "content-type": "application/json; charset=utf-8", "cache-control": "no-store", vary: "origin",
    "access-control-allow-origin": SITES.includes(origin) ? origin : SITES[0],
  };
  const send = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers });
  if (req.method !== "POST") return send(405, { error: "Không có trang này" });
  const text = await req.text();
  if (text.length > 4000) return send(413, { error: "Dữ liệu quá lớn" });
  let body;
  try { body = Object(JSON.parse(text)); } catch { return send(400, { error: "JSON không hợp lệ" }); }
  // cf-connecting-ip is set by the proxy in front of Supabase; x-forwarded-for can be made up by the caller.
  const { status, data } = await handle(body, req.headers.get("cf-connecting-ip") ?? "");
  return send(status, data);
});
