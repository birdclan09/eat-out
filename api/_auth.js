// Accounts and sign-in.
// - With the database set up (Upstash Redis): invite-only accounts, email + password, a long-lived session cookie.
//   Roles: "owner" (you) and "tester". Testers can browse, pull data and request menus, with a daily limit on AI runs.
// - The old shared EDIT_KEY still works as an owner sign-in (header x-edit-key or the old eo_auth cookie), so nothing breaks
//   before the database exists, and it is how the first owner account is created.
const crypto = require("crypto");
const db = require("./_db");
const DAY = 86400, SESS_DAYS = 400;
const tok = () => crypto.createHmac("sha256", String(process.env.EDIT_KEY || "")).update("eat-out-login-v1").digest("hex");
const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const ck = (req, n) => { const m = new RegExp("(?:^|;\\s*)" + n + "=([A-Za-z0-9_-]+)").exec(req.headers.cookie || ""); return m ? m[1] : ""; };
const sha = s => crypto.createHash("sha256").update(String(s)).digest("hex");
const rnd = (n = 24) => crypto.randomBytes(n).toString("base64url");
const normEmail = e => String(e || "").trim().toLowerCase().slice(0, 120);
const validEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const pub = u => u && { id: u.id, email: u.email, name: u.name, role: u.role, t: u.t, blocked: !!u.blocked };

function keyOk(req) {
  if (!process.env.EDIT_KEY) return false;
  const h = req.headers["x-edit-key"];
  if (h && eq(h, process.env.EDIT_KEY)) return true;
  const c = ck(req, "eo_auth");
  return !!c && eq(c, tok());
}
// Signed-in user for this request, or null. Edit-key holders count as the owner.
async function user(req) {
  if (db.configured()) {
    const t = ck(req, "eo_sess");
    if (t) {
      try {
        const id = await db.cmd("GET", "s:" + sha(t));
        if (id) { const u = await db.getJ("u:" + id); if (u && !u.blocked) return u; }
      } catch (e) {}
    }
  }
  if (keyOk(req)) { // old edit-key devices act as the owner account once it exists
    if (db.configured()) { try { const oid = await db.cmd("GET", "owner"); const o = oid && await db.getJ("u:" + oid); if (o) return { ...o, viaKey: true }; } catch (e) {} }
    return { id: "owner-key", role: "owner", name: "Owner", email: "", viaKey: true };
  }
  if (!process.env.EDIT_KEY && !db.configured()) return { id: "me", role: "owner", name: "Owner", email: "", open: true }; // nothing configured: old open behavior
  return null;
}
const ok = async req => !!(await user(req));

async function hashPw(pw) { const salt = rnd(16); const h = await new Promise((y, n) => crypto.scrypt(String(pw), salt, 64, (e, k) => e ? n(e) : y(k.toString("hex")))); return "s1$" + salt + "$" + h; }
async function checkPw(pw, stored) { const [v, salt, h] = String(stored || "").split("$"); if (v !== "s1" || !salt || !h) return false;
  const k = await new Promise((y, n) => crypto.scrypt(String(pw), salt, 64, (e, d) => e ? n(e) : y(d.toString("hex")))); return eq(k, h); }

async function startSession(res, u) {
  const t = rnd(32); await db.cmd("SET", "s:" + sha(t), u.id, "EX", SESS_DAYS * DAY);
  res.setHeader("Set-Cookie", `eo_sess=${t}; Max-Age=${SESS_DAYS * DAY}; Path=/; HttpOnly; Secure; SameSite=Lax`);
}
async function endSession(req, res) {
  const t = ck(req, "eo_sess"); if (t && db.configured()) { try { await db.cmd("DEL", "s:" + sha(t)); } catch (e) {} }
  res.setHeader("Set-Cookie", ["eo_sess=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax", "eo_auth=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax"]);
}
function setKeyCookie(res) { res.setHeader("Set-Cookie", `eo_auth=${tok()}; Max-Age=34560000; Path=/; HttpOnly; Secure; SameSite=Lax`); }

// Daily limit on AI runs (menu imports and checks) for testers; the owner has none. TESTER_DAILY_AI env var changes it (default 10).
const LIMIT = () => { const n = parseInt(process.env.TESTER_DAILY_AI, 10); return n >= 0 ? n : 10; };
// Testers also can't run requests back to back: at most BURST (env TESTER_BURST, default 3) per 10-minute window, so bulk runs are blocked.
const BURST = () => { const n = parseInt(process.env.TESTER_BURST, 10); return n >= 1 ? n : 3; };
async function useAi(u, bulk) {
  if (!u || u.role === "owner" || !db.configured()) return { ok: true };
  if (bulk) return { ok: false, code: 403, error: "Bulk menu imports are only for the app owner." };
  const bk = "burst:" + u.id + ":" + Math.floor(Date.now() / 600000), bn = await db.cmd("INCR", bk);
  if (bn === 1) await db.cmd("EXPIRE", bk, 1200);
  if (bn > BURST()) { await db.cmd("DECR", bk); return { ok: false, error: `Slow down: testers can run ${BURST()} menu requests every 10 minutes. Try again in a few minutes.` }; }
  const k = "use:" + u.id + ":" + new Date().toISOString().slice(0, 10), lim = Number.isFinite(u.limit) ? u.limit : LIMIT();
  const n = await db.cmd("INCR", k); if (n === 1) await db.cmd("EXPIRE", k, 2 * DAY);
  if (n > lim) { await db.cmd("DECR", k); await db.cmd("DECR", bk); return { ok: false, error: `Daily limit reached: testers can run ${lim} menu request${lim === 1 ? "" : "s"} a day. Try again tomorrow.` }; }
  return { ok: true, used: n, limit: lim };
}
// Standard gate for API routes: returns the user or sends 401 and returns null.
async function need(req, res) { const u = await user(req); if (!u) { res.status(401).json({ error: "Please sign in." }); return null; } return u; }

module.exports = { user, ok, need, useAi, hashPw, checkPw, startSession, endSession, setKeyCookie, keyOk, rnd, sha, normEmail, validEmail, pub, LIMIT, DAY };
