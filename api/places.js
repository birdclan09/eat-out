const gridFix = require("./_grid");
// Nearby restaurants via Geoapify Places (OpenStreetMap data). Key stays in env var GEOAPIFY_KEY.
module.exports = async (req, res) => {
  // Invite-only once accounts exist: these lookups cost money, so only signed-in people can run them.
  if (require("./_db").configured() && !(await require("./_auth").ok(req))) return res.status(401).json({ error: "Please sign in." });
  res.setHeader("Cache-Control", "s-maxage=3600");
  const key = process.env.GEOAPIFY_KEY;
  if (!key) return res.status(501).json({ error: "GEOAPIFY_KEY not set" });
  const la = +req.query.lat, lo = +req.query.lon, rad = Math.min(+req.query.r || 8047, 10000);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return res.status(400).json({ error: "Missing location." });
  try {
    // Shared cache: the search runs on a ~1 km grid square (extra radius covers the snap), so everyone near the same spot reuses one Geoapify request for 7 days.
    // Distances are then worked out from each person's exact position below.
    const cache = require("./_cache"), cla = Math.round(la * 100) / 100, clo = Math.round(lo * 100) / 100, rb = Math.ceil(rad / 1000), ck = `pl:${cla.toFixed(2)},${clo.toFixed(2)},${rb}`;
    let feats = await cache.get(ck);
    if (!Array.isArray(feats)) {
      const url = `https://api.geoapify.com/v2/places?categories=catering.restaurant,catering.fast_food,catering.cafe&filter=circle:${clo},${cla},${rb * 1000 + 1000}&bias=proximity:${clo},${cla}&limit=500&apiKey=${key}`;
      const r = await fetch(url);
      const j = await r.json().catch(() => null);
      if (!r.ok || !j) return res.status(502).json({ error: `Places service returned ${r.status}`, detail: JSON.stringify(j).slice(0, 200) });
      // Keep only the fields used below so the saved copy stays small.
      feats = (j.features || []).map(f => { const p = f.properties || {}, raw = (p.datasource && p.datasource.raw) || {}; return { name: p.name, lat: p.lat, lon: p.lon, address_line2: p.address_line2, categories: p.categories, catering: { cuisine: (p.catering && p.catering.cuisine) || "" }, website: p.website, opening_hours: p.opening_hours, datasource: { raw: { website: raw.website, "contact:website": raw["contact:website"], "brand:website": raw["brand:website"], "brand:wikidata": raw["brand:wikidata"], opening_hours: raw.opening_hours } } }; }).filter(p => p.name);
      if (feats.length) await cache.set(ck, feats, 7 * cache.DAY);
    }
    const j = { features: feats.map(p => ({ properties: p })) };
    const t = Math.PI / 180, seen = new Map();
    for (const f of j.features || []) {
      const p = f.properties || {};
      if (!p.name) continue;
      const mi = (p.distance != null ? p.distance : Math.sqrt(((p.lon - lo) * t * Math.cos(la * t)) ** 2 + ((p.lat - la) * t) ** 2) * 6371000) / 1609.34;
      if (mi * 1609.34 > rad) continue;
      const k = p.name.toLowerCase().replace(/[^a-z0-9]/g, "");
      const raw = (p.datasource && p.datasource.raw) || {};
      const cats = (p.categories || []).filter(c => c.startsWith("catering."));
      const cafe = cats.some(c => c.startsWith("catering.cafe")) && !cats.some(c => /^catering\.(restaurant|fast_food)/.test(c));
      const cuisine = [(p.catering && p.catering.cuisine) || "", ...cats.map(c => c.split(".").slice(2).join(" "))].filter(Boolean).join(";");
      if (!seen.has(k) || seen.get(k).mi > mi) seen.set(k, { name: p.name, mi, addr: gridFix(p.address_line2 ? p.address_line2.split(",")[0] : "", p.lat, p.lon), cuisine, cafe, web: p.website || raw.website || raw["contact:website"] || raw["brand:website"] || "", wd: raw["brand:wikidata"] || "", hours: raw.opening_hours || p.opening_hours || "", la: p.lat, lo: p.lon });
    }
    res.status(200).json({ items: [...seen.values()].sort((a, b) => a.mi - b.mi), source: "geoapify" });
  } catch (e) {
    res.status(502).json({ error: "Could not reach the places service.", detail: String(e.message || e).slice(0, 80) });
  }
};
