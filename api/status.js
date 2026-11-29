// Is this place still open, and its weekly hours? Asks Google Places (Text Search Enterprise because of opening hours: name, location, business status, hours) once per place,
// and the answer is cached at the edge for 30 days so each place costs about one call a month.
// Answers: "open", "closed" (Google marks it permanently closed), "missing" (Google has nothing by that name there),
// or "unknown" (no key, or Google failed; never used to hide anything).
const STOP = /^(the|and|of|de|la|el|los|las|restaurant|restaurants|grill|cafe|co|llc|inc|bar|food|foods|kitchen)$/;
const words = n => String(n || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/['’`]s\b/g, "").replace(/['’`]/g, "").split(/[^a-z0-9]+/).filter(w => w.length > 2 && !STOP.test(w));
const stem = w => w.length > 3 ? w.replace(/(es|s)$/, "") : w;
const sameName = (a, b) => { const A = words(a).map(stem), B = new Set(words(b).map(stem)); return A.some(w => B.has(w)); };
const meters = (la1, lo1, la2, lo2) => { const t = Math.PI / 180, x = (lo2 - lo1) * t * Math.cos((la1 + la2) / 2 * t), y = (la2 - la1) * t; return Math.sqrt(x * x + y * y) * 6371000; };

module.exports = async (req, res) => {
  const n = String(req.query.n || "").trim().slice(0, 120), la = +req.query.la, lo = +req.query.lo, gk = process.env.GOOGLE_PLACES_KEY;
  const send = (status, extra, long) => { res.setHeader("Cache-Control", long ? "public, max-age=86400, s-maxage=2592000" : "no-store"); res.status(200).json({ status, ...extra }); };
  if (!n || !Number.isFinite(la) || !Number.isFinite(lo)) return res.status(400).json({ error: "Missing name or location." });
  if (!gk) return send("unknown", { why: "no key" });
  try {
    const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 6000);
    const r = await fetch("https://places.googleapis.com/v1/places:searchText", { signal: ac.signal, method: "POST", headers: { "Content-Type": "application/json", "X-Goog-Api-Key": gk, "X-Goog-FieldMask": "places.displayName,places.location,places.businessStatus,places.regularOpeningHours.periods" }, body: JSON.stringify({ textQuery: n, locationBias: { circle: { center: { latitude: la, longitude: lo }, radius: 300 } }, maxResultCount: 5 }) });
    clearTimeout(tm);
    if (!r.ok) return send("unknown", { why: "google " + r.status });
    const j = await r.json();
    const near = (j.places || []).map(p => ({ name: p.displayName && p.displayName.text || "", bs: p.businessStatus || "", per: p.regularOpeningHours && p.regularOpeningHours.periods, m: p.location ? meters(la, lo, p.location.latitude, p.location.longitude) : 1e9 })).filter(p => p.m <= 250 && sameName(n, p.name)).sort((a, b) => a.m - b.m);
    if (!near.length) return send("missing", { seen: (j.places || []).map(p => p.displayName && p.displayName.text).slice(0, 5) }, true);
    const p = near[0];
    // Weekly hours as [day 0=Sun, hour, minute] pairs; the phone works out "Closed now" in local time. No close = open 24 hours.
    const P = (p.per || []).map(q => ({ o: [q.open.day, q.open.hour || 0, q.open.minute || 0], c: q.close ? [q.close.day, q.close.hour || 0, q.close.minute || 0] : null })).filter(q => q.o[0] != null);
    send(p.bs === "CLOSED_PERMANENTLY" ? "closed" : p.bs === "CLOSED_TEMPORARILY" ? "temp" : "open", { google: p.name, businessStatus: p.bs, m: Math.round(p.m), hours: P.length ? P : null }, true);
  } catch (e) { send("unknown", { why: String(e.message || e).slice(0, 80) }); }
};
