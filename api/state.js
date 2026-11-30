// App state saved on the server so every device matches.
// GET  /api/state?u=me          -> { configured, state }   (state = { fav, meal, goals, prefs, rev, t } or null)
// POST /api/state { u, state, baseRev } -> { ok, rev } | { conflict:true, state } when someone saved since baseRev
// Needs a signed-in account (or the old edit key). Each account gets its own copy; before accounts exist it is one shared "me" copy.
const { readState, writeState } = require("./_state");
const isObj = v => v && typeof v === "object" && !Array.isArray(v);
const int = (v, hi) => { const x = Math.round(+v); return Number.isFinite(x) && x > 0 && x <= hi ? x : 0; };
const str = (v, n) => String(v == null ? "" : v).slice(0, n);
const crv = c => { c = isObj(c) ? c : {};
  return { h: Array.isArray(c.h) ? c.h.slice(0, 60).map(x => str(x, 40)) : [], a: Array.isArray(c.a) ? c.a.filter(Array.isArray).slice(0, 40).map(x => [str(x[0], 40), str(x[1], 20)]) : [] }; };
function clean(s) {
  s = isObj(s) ? s : {};
  const fav = isObj(s.fav) ? s.fav : {}, meal = isObj(s.meal) ? s.meal : {}, goals = isObj(s.goals) ? s.goals : {}, prefs = isObj(s.prefs) ? s.prefs : {};
  return {
    fav: { f: isObj(fav.f) ? fav.f : {}, r: isObj(fav.r) ? fav.r : {}, m: isObj(fav.m) ? fav.m : {} },
    meal: { r: String(meal.r || "").slice(0, 120), items: Array.isArray(meal.items) ? meal.items.slice(0, 200) : [] },
    goals: { p: int(goals.p, 500), c: int(goals.c, 10000), cb: int(goals.cb, 1000), f: int(goals.f, 500) },
    prefs: { fo: !!prefs.fo, mo: !!prefs.mo, crv: crv(prefs.crv), oc: oc(prefs.oc), ...(isObj(prefs.dr) ? { dr: dr(prefs.dr) } : {}) },
  };
}
// Food rules: per macro Off / at least (g) / at most (l) plus the macro to rank by.
const DRKEYS = ["c", "p", "rp", "cb", "rcb", "f", "rf"];
const dr = d => { const r = {}, s = isObj(d.r) ? d.r : {}; for (const k of DRKEYS) { const x = isObj(s[k]) ? s[k] : {}, rt = k[0] === "r", n = Math.round(+x.v * 10) / 10, v = rt ? (n > 0 && n <= 10000 ? n : 0) : int(x.v, 10000); r[k] = { m: (x.m === "g" || x.m === "l") && v ? x.m : "", v }; if (rt) { r[k].u = x.u === "pct" ? "pct" : "cal"; r[k].n = int(x.n, 5000) || 100; } } if (isObj(s.ra) && !isObj(s.rp)) { const v = Math.round(+s.ra.v * 10) / 10; r.rp = { m: (s.ra.m === "g" || s.ra.m === "l") && v > 0 ? s.ra.m : "", v: v > 0 ? v : 0, u: "cal", n: 100 }; } const tp = d.top === "ra" ? "rp" : d.top; return { r, top: DRKEYS.includes(tp) ? tp : "c", sc: d.sc === "meal" ? "meal" : "food" }; };
// Your open / out-of-business calls per place ("name|lat|lon" -> "open" or "closed").
const oc = o => { const r = {}; if (o && typeof o === "object" && !Array.isArray(o)) Object.keys(o).slice(0, 500).forEach(k => { if (k.length <= 200 && (o[k] === "open" || o[k] === "closed")) r[k] = o[k]; }); return r; };
module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const A = require("./_auth"), db = require("./_db");
  const who = await A.user(req);
  if (!who) return res.status(401).json({ error: "Please sign in." });
  const b = req.method === "POST" ? (typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {}) : {};
  // Accounts: each signed-in person has their own copy in the database (st:<user id>).
  if (db.configured() && who.id !== "owner-key") {
    const k = "st:" + who.id;
    try {
      if (req.method === "GET") return res.status(200).json({ configured: true, state: await db.getJ(k), user: A.pub(who) });
      if (req.method !== "POST") return res.status(405).json({ error: "Use GET or POST." });
      if (JSON.stringify(b.state || {}).length > 250000) return res.status(413).json({ error: "State is too large." });
      const cur = await db.getJ(k);
      if (cur && Number(b.baseRev) !== cur.rev) return res.status(200).json({ ok: false, conflict: true, state: cur });
      const next = { ...clean(b.state), rev: (cur ? cur.rev : 0) + 1, t: new Date().toISOString() };
      await db.setJ(k, next); return res.status(200).json({ ok: true, rev: next.rev, t: next.t });
    } catch (e) { return res.status(502).json({ error: String(e.message || e).slice(0, 200) }); }
  }
  // Before accounts exist: the old single shared copy ("me") on the GitHub data branch.
  if (!process.env.GITHUB_TOKEN) return res.status(200).json({ configured: false, state: null });
  const u = "me";
  try {
    if (req.method === "GET") { const { data } = await readState(); return res.status(200).json({ configured: true, state: data.users[u] || null }); }
    if (req.method !== "POST") return res.status(405).json({ error: "Use GET or POST." });
    if (JSON.stringify(b.state || {}).length > 250000) return res.status(413).json({ error: "State is too large." });
    for (let attempt = 0; attempt < 2; attempt++) {
      const { data, sha } = await readState(), cur = data.users[u];
      if (cur && Number(b.baseRev) !== cur.rev) return res.status(200).json({ ok: false, conflict: true, state: cur });
      const next = { ...clean(b.state), rev: (cur ? cur.rev : 0) + 1, t: new Date().toISOString() };
      data.users[u] = next;
      try { await writeState(data, sha, "App state: " + u); return res.status(200).json({ ok: true, rev: next.rev, t: next.t }); }
      catch (e) { if (e.status === 409 && attempt === 0) continue; throw e; }
    }
  } catch (e) { res.status(502).json({ error: String(e.message || e).slice(0, 200) }); }
};
