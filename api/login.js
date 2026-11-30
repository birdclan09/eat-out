// Accounts (one function for all account actions, to stay under the Hobby plan's function limit).
// GET                      -> { user, accounts, setup }  who is signed in; accounts = database set up; setup = no owner account yet
// POST {action:"signin", email, password}
// POST {action:"signup", invite, name, email, password}   invite-only
// POST {action:"setup", key, name, email, password}       first owner account, needs the old edit key; copies your synced data over
// POST {action:"reset", code, password}                   set a new password from a reset link
// POST {action:"signout"}
// Owner only: {action:"invite", note} -> {code}; {action:"users"} -> {users, invites}; {action:"resetlink", id} -> {code};
//             {action:"block", id, on}; {action:"limit", id, n}; {action:"uninvite", code}
// Old: POST {key} signs in with the edit key (kept so existing devices keep working).
const A = require("./_auth"), db = require("./_db");
const body = req => typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
const pwOk = p => typeof p === "string" && p.length >= 8 && p.length <= 200;
const tooMany = async (req, what) => { // slow down password guessing: 10 tries per 15 minutes per IP and action
  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "x", k = "rl:" + what + ":" + A.sha(ip);
  const n = await db.cmd("INCR", k); if (n === 1) await db.cmd("EXPIRE", k, 900); return n > 10; };

async function newUser({ email, name, password, role, by }) {
  const id = A.rnd(9), u = { id, email, name: String(name || "").trim().slice(0, 60) || email.split("@")[0], role, pw: await A.hashPw(password), t: new Date().toISOString(), by: by || null };
  const got = await db.cmd("SET", "u:email:" + email, id, "NX"); if (got !== "OK") return null;
  await db.setJ("u:" + id, u); await db.cmd("SADD", "users", id); return u;
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    if (req.method === "GET") {
      const u = await A.user(req), accounts = db.configured();
      const setup = accounts ? !(await db.cmd("SCARD", "users")) : false;
      return res.status(200).json({ ok: !!u, user: u ? A.pub(u) : null, viaKey: !!(u && u.viaKey), accounts, setup, needsKey: !!process.env.EDIT_KEY, site: process.env.VERCEL_PROJECT_PRODUCTION_URL || "" });
    }
    if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
    const b = body(req), act = b.action || (b.logout ? "signout" : b.key ? "key" : "");
    if (act === "signout") { await A.endSession(req, res); return res.status(200).json({ ok: false }); }
    if (act === "key") { // old edit-key sign-in
      if (!A.keyOk({ headers: { "x-edit-key": String(b.key || "") } })) return res.status(401).json({ error: "Wrong or missing edit key." });
      A.setKeyCookie(res); return res.status(200).json({ ok: true });
    }
    if (!db.configured()) return res.status(501).json({ error: "Accounts aren't set up on the server yet." });
    const email = A.normEmail(b.email);

    if (act === "signin") {
      if (await tooMany(req, "in")) return res.status(429).json({ error: "Too many tries. Wait 15 minutes and try again." });
      const id = await db.cmd("GET", "u:email:" + email), u = id && await db.getJ("u:" + id);
      if (!u || !(await A.checkPw(b.password, u.pw))) return res.status(401).json({ error: "Email or password is wrong." });
      if (u.blocked) return res.status(403).json({ error: "This account is paused. Ask the app owner." });
      await A.startSession(res, u); return res.status(200).json({ ok: true, user: A.pub(u) });
    }
    if (act === "setup") {
      if (await db.cmd("SCARD", "users")) return res.status(409).json({ error: "The owner account already exists. Sign in instead." });
      if (!A.keyOk({ headers: { "x-edit-key": String(b.key || "") } }) && !A.keyOk(req)) return res.status(401).json({ error: "Wrong edit key." });
      if (!A.validEmail(email)) return res.status(400).json({ error: "Enter a valid email." });
      if (!pwOk(b.password)) return res.status(400).json({ error: "Use a password with at least 8 characters." });
      const u = await newUser({ email, name: b.name, password: b.password, role: "owner" });
      if (!u) return res.status(409).json({ error: "That email already has an account." });
      await db.cmd("SET", "owner", u.id);
      // Bring over the data you already synced with the edit key (favorites, meal, goals, rules).
      try { const { readState } = require("./_state"); const { data } = await readState(); if (data.users && data.users.me) await db.setJ("st:" + u.id, data.users.me); } catch (e) {}
      await A.startSession(res, u); return res.status(200).json({ ok: true, user: A.pub(u) });
    }
    if (act === "signup") {
      if (await tooMany(req, "up")) return res.status(429).json({ error: "Too many tries. Wait 15 minutes and try again." });
      const code = String(b.invite || "").slice(0, 64), inv = code && await db.getJ("inv:" + code);
      if (!inv) return res.status(400).json({ error: "This invite link is no longer valid. Ask for a new one." });
      if (!A.validEmail(email)) return res.status(400).json({ error: "Enter a valid email." });
      if (!pwOk(b.password)) return res.status(400).json({ error: "Use a password with at least 8 characters." });
      const u = await newUser({ email, name: b.name, password: b.password, role: "tester", by: inv.by });
      if (!u) return res.status(409).json({ error: "That email already has an account. Sign in instead." });
      await db.cmd("DEL", "inv:" + code); await db.cmd("SREM", "invites", code);
      await A.startSession(res, u); return res.status(200).json({ ok: true, user: A.pub(u) });
    }
    if (act === "reset") {
      if (await tooMany(req, "rs")) return res.status(429).json({ error: "Too many tries. Wait 15 minutes and try again." });
      const code = String(b.code || "").slice(0, 64), id = code && await db.cmd("GET", "rst:" + code), u = id && await db.getJ("u:" + id);
      if (!u) return res.status(400).json({ error: "This reset link is no longer valid. Ask for a new one." });
      if (!pwOk(b.password)) return res.status(400).json({ error: "Use a password with at least 8 characters." });
      u.pw = await A.hashPw(b.password); await db.setJ("u:" + u.id, u); await db.cmd("DEL", "rst:" + code);
      await A.startSession(res, u); return res.status(200).json({ ok: true, user: A.pub(u) });
    }

    // Owner tools
    const me = await A.user(req);
    if (!me || me.role !== "owner") return res.status(403).json({ error: "Only the app owner can do that." });
    if (act === "invite") {
      const code = A.rnd(12); await db.setJ("inv:" + code, { by: me.id, note: String(b.note || "").slice(0, 60), t: new Date().toISOString() }, 14 * A.DAY);
      await db.cmd("SADD", "invites", code); return res.status(200).json({ ok: true, code, days: 14 });
    }
    if (act === "uninvite") { const c = String(b.code || ""); await db.cmd("DEL", "inv:" + c); await db.cmd("SREM", "invites", c); return res.status(200).json({ ok: true }); }
    if (act === "users") {
      const ids = await db.cmd("SMEMBERS", "users") || [], day = new Date().toISOString().slice(0, 10), users = [];
      for (const id of ids) { const u = await db.getJ("u:" + id); if (!u) continue; const n = +(await db.cmd("GET", "use:" + id + ":" + day)) || 0;
        users.push({ ...A.pub(u), usedToday: n, limit: u.role === "owner" ? null : Number.isFinite(u.limit) ? u.limit : A.LIMIT() }); }
      const codes = await db.cmd("SMEMBERS", "invites") || [], invites = [];
      for (const c of codes) { const i = await db.getJ("inv:" + c); if (i) invites.push({ code: c, note: i.note, t: i.t }); else await db.cmd("SREM", "invites", c); }
      users.sort((x, y) => (x.role === "owner" ? -1 : 0) - (y.role === "owner" ? -1 : 0) || String(x.t).localeCompare(String(y.t)));
      return res.status(200).json({ ok: true, users, invites });
    }
    const tid = String(b.id || ""), t = tid && await db.getJ("u:" + tid);
    if (!t) return res.status(404).json({ error: "No such user." });
    if (act === "resetlink") { const code = A.rnd(12); await db.cmd("SET", "rst:" + code, t.id, "EX", 3 * A.DAY); return res.status(200).json({ ok: true, code, days: 3 }); }
    if (t.role === "owner") return res.status(400).json({ error: "That's the owner account." });
    if (act === "block") { t.blocked = !!b.on; await db.setJ("u:" + t.id, t); return res.status(200).json({ ok: true }); }
    if (act === "limit") { const n = parseInt(b.n, 10); if (n >= 0 && n <= 200) t.limit = n; else delete t.limit; await db.setJ("u:" + t.id, t); return res.status(200).json({ ok: true }); }
    return res.status(400).json({ error: "Unknown action." });
  } catch (e) { return res.status(502).json({ error: String(e.message || e).slice(0, 200) }); }
};
