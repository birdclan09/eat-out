// Weekly hours for a place, from Geoapify Places (OpenStreetMap data; free plan with no card on file, so it can never bill).
// One request per place (1 credit), cached at the edge for 30 days.
// Answers: "open" (found a same-named place within 250 m; hours included when OpenStreetMap lists them) or "unknown" (no key, nothing found, or Geoapify failed).
// Unlike Google, OpenStreetMap can't say "permanently closed", so this never marks a place closed or missing and never hides anything.
const STOP = /^(the|and|of|de|la|el|los|las|restaurant|restaurants|grill|cafe|co|llc|inc|bar|food|foods|kitchen)$/;
const words = n => String(n || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/['’`]s\b/g, "").replace(/['’`]/g, "").split(/[^a-z0-9]+/).filter(w => w.length > 2 && !STOP.test(w));
const stem = w => w.length > 3 ? w.replace(/(es|s)$/, "") : w;
const sameName = (a, b) => { const A = words(a).map(stem), B = new Set(words(b).map(stem)); return A.some(w => B.has(w)); };
const meters = (la1, lo1, la2, lo2) => { const t = Math.PI / 180, x = (lo2 - lo1) * t * Math.cos((la1 + la2) / 2 * t), y = (la2 - la1) * t; return Math.sqrt(x * x + y * y) * 6371000; };

// OpenStreetMap opening_hours text -> weekly periods [{o:[day,hour,min], c:[day,hour,min]|null}], day 0 = Sunday.
// Handles the common shapes ("Mo-Sa 09:00-21:00; Su 10:00-18:00", "24/7", "off", several time ranges, past-midnight closes).
// Anything fancier (holidays, months, week numbers, "sunrise") returns null, and the app then simply shows no hours.
const DAYS = { su: 0, mo: 1, tu: 2, we: 3, th: 4, fr: 5, sa: 6 };
const parseHours = txt => {
  const s = String(txt || "").trim();
  if (!s || s.length > 400) return null;
  if (/^24\/7$/i.test(s)) return [0, 1, 2, 3, 4, 5, 6].map(d => ({ o: [d, 0, 0], c: [(d + 1) % 7, 0, 0] }));
  const byDay = {};
  for (const rule of s.split(";").map(x => x.trim()).filter(Boolean)) {
    const m = rule.match(/^([A-Za-z]{2}(?:\s*[-,]\s*[A-Za-z]{2})*)?\s*(off|closed|[0-9:,\s+-]+)$/i);
    if (!m) return null;
    const days = [];
    if (!m[1]) for (let d = 0; d < 7; d++) days.push(d);
    else for (const part of m[1].split(",").map(x => x.trim())) {
      const r = part.split("-").map(x => DAYS[x.trim().slice(0, 2).toLowerCase()]);
      if (r.some(x => x === undefined)) return null;
      if (r.length === 1) days.push(r[0]);
      else for (let d = r[0], n = 0; n < 8; n++, d = (d + 1) % 7) { days.push(d); if (d === r[1]) break; }
    }
    const t = m[2].trim();
    if (/^(off|closed)$/i.test(t)) { days.forEach(d => { byDay[d] = []; }); continue; }
    const spans = [];
    for (const rg of t.split(",").map(x => x.trim()).filter(Boolean)) {
      const x = rg.match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
      if (!x || +x[1] > 24 || +x[3] > 24 || +x[2] > 59 || +x[4] > 59) return null;
      spans.push([+x[1], +x[2], +x[3], +x[4]]);
    }
    if (!spans.length) return null;
    days.forEach(d => { byDay[d] = spans; });
  }
  const out = [];
  for (const d of Object.keys(byDay).map(Number)) {
    for (const [h1, m1, h2, m2] of byDay[d]) {
      const a = h1 * 60 + m1, b = h2 * 60 + m2, over = b <= a || h2 === 24;
      out.push({ o: [d, h1 % 24, m1], c: [over ? (d + 1) % 7 : d, h2 % 24, m2] });
    }
  }
  return out.length ? out : null;
};

module.exports = async (req, res) => {
  // Signed-in people only once accounts exist, same as the other lookups.
  if (require("./_db").configured() && !(await require("./_auth").ok(req))) return res.status(401).json({ error: "Please sign in." });
  const n = String(req.query.n || "").trim().slice(0, 120), la = +req.query.la, lo = +req.query.lo, key = process.env.GEOAPIFY_KEY;
  const send = (status, extra, long) => { res.setHeader("Cache-Control", long ? "public, max-age=86400, s-maxage=2592000" : "no-store"); res.status(200).json({ status, ...extra }); };
  if (!n || !Number.isFinite(la) || !Number.isFinite(lo)) return res.status(400).json({ error: "Missing name or location." });
  // Shared cache first: one Geoapify request per place for everyone, kept 30 days (7 days when the place wasn't listed). Errors are never cached.
  const cache = require("./_cache"), ck = "st:" + words(n).map(stem).join(" ") + "|" + la.toFixed(4) + "|" + lo.toFixed(4);
  const hit = await cache.get(ck);
  if (hit && hit.status) return send(hit.status, hit.extra || {}, true);
  if (!key) return send("unknown", { why: "no key" });
  try {
    const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 6000);
    const u = `https://api.geoapify.com/v2/places?categories=catering&name=${encodeURIComponent(n)}&filter=circle:${lo},${la},250&bias=proximity:${lo},${la}&limit=10&apiKey=${key}`;
    const r = await fetch(u, { signal: ac.signal });
    clearTimeout(tm);
    if (!r.ok) return send("unknown", { why: "geoapify " + r.status });
    const j = await r.json();
    const near = (j.features || []).map(f => f.properties || {}).filter(p => p.name && p.lat != null && p.lon != null && sameName(n, p.name))
      .map(p => ({ p, m: meters(la, lo, p.lat, p.lon) })).filter(x => x.m <= 250).sort((a, b) => a.m - b.m);
    if (!near.length) { await cache.set(ck, { status: "unknown", extra: { why: "not listed" } }, 7 * cache.DAY); return send("unknown", { why: "not listed" }); }
    const p = near[0].p, raw = (p.datasource && p.datasource.raw) || {};
    const H = parseHours(p.opening_hours || raw.opening_hours);
    const extra = { source: "openstreetmap", m: Math.round(near[0].m), hours: H };
    await cache.set(ck, { status: "open", extra }, 30 * cache.DAY);
    send("open", extra, true);
  } catch (e) { send("unknown", { why: String(e.message || e).slice(0, 80) }); }
};
