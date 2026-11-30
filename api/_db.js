// Tiny Upstash Redis REST client (the free Vercel Marketplace database). No package needed.
// Vercel's Upstash integration sets KV_REST_API_URL / KV_REST_API_TOKEN; a direct Upstash setup uses UPSTASH_REDIS_REST_URL / _TOKEN.
// Vercel names these from the prefix chosen when connecting (KV_REST_API_URL by default, STORAGE_KV_REST_API_URL etc. with a custom prefix),
// so take the standard names first, then any variable ending in _REST_API_URL / _REST_API_TOKEN (never the read-only token).
const envEnd = suf => { const k = Object.keys(process.env).filter(n => n.endsWith(suf) && !/READ_ONLY/.test(n)).sort()[0]; return k ? process.env[k] : ""; };
const URL_ = () => process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || envEnd("_REST_API_URL") || envEnd("REDIS_REST_URL") || "";
const TOK = () => process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || envEnd("_REST_API_TOKEN") || envEnd("REDIS_REST_TOKEN") || "";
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
