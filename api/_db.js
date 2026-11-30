// Tiny Upstash Redis REST client (the free Vercel Marketplace database). No package needed.
// Vercel's Upstash integration sets KV_REST_API_URL / KV_REST_API_TOKEN; a direct Upstash setup uses UPSTASH_REDIS_REST_URL / _TOKEN.
const URL_ = () => process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
const TOK = () => process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";
const configured = () => !!(URL_() && TOK());
async function cmd(...args) {
  const r = await fetch(URL_(), { method: "POST", headers: { Authorization: "Bearer " + TOK(), "Content-Type": "application/json" }, body: JSON.stringify(args.map(String)) });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || j.error) throw new Error("Database error" + (j && j.error ? ": " + j.error : " (" + r.status + ")"));
  return j.result;
}
const getJ = async k => { const v = await cmd("GET", k); if (v == null) return null; try { return JSON.parse(v); } catch (e) { return null; } };
const setJ = (k, v, ttlSec) => ttlSec ? cmd("SET", k, JSON.stringify(v), "EX", ttlSec) : cmd("SET", k, JSON.stringify(v));
module.exports = { configured, cmd, getJ, setJ };
