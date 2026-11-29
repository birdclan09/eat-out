// Finds a restaurant's logo and serves it from this app's own address (cached for 30 days).
// GET ?d=domain.com&wd=Q1234   Order: the site's own app icon (apple-touch-icon / largest icon),
// then the brand logo on Wikidata, then Google's favicon service. 404 if nothing usable.
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const timed = async (u, ms, opt = {}) => {
  const c = new AbortController(), t = setTimeout(() => c.abort(), ms);
  try { return await fetch(u, { redirect: "follow", ...opt, signal: c.signal, headers: { "User-Agent": UA, ...(opt.headers || {}) } }); } finally { clearTimeout(t); }
};
const getImg = async (u, min = 700) => {
  try {
    const r = await timed(u, 5000);
    const ct = (r.headers.get("content-type") || "").toLowerCase();
    if (!r.ok || !/^image\//.test(ct) || /x-icon|vnd\.microsoft/.test(ct) && min > 2000) return null;
    const b = Buffer.from(await r.arrayBuffer());
    return b.length >= min ? { b, ct } : null;
  } catch (e) { return null; }
};
// Pick icon links from a page's HTML, biggest first, apple-touch-icon preferred.
const iconLinks = (html, base) => {
  const out = [];
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0], rel = (tag.match(/rel\s*=\s*["']?([^"'>]+)/i) || [])[1] || "", href = (tag.match(/href\s*=\s*["']?([^"'\s>]+)/i) || [])[1];
    if (!href || !/icon/i.test(rel) || /mask-icon/i.test(rel)) continue;
    const sz = +((tag.match(/sizes\s*=\s*["']?(\d+)/i) || [])[1] || 0);
    let url; try { url = new URL(href.replace(/&amp;/g, "&"), base).href; } catch (e) { continue; }
    if (/\.svg(\?|$)/i.test(url)) continue;
    out.push({ url, score: (/apple-touch/i.test(rel) ? 1000 : 0) + (sz || (/apple-touch/i.test(rel) ? 180 : 16)) });
  }
  return out.sort((a, b) => b.score - a.score).map(x => x.url);
};
const fromSite = async d => {
  for (const base of [`https://${d}/`, `https://www.${d}/`]) {
    try {
      const r = await timed(base, 5000, { headers: { Accept: "text/html" } });
      if (!r.ok) continue;
      const html = (await r.text()).slice(0, 300000), at = r.url || base;
      for (const u of [...iconLinks(html, at).slice(0, 4), new URL("/apple-touch-icon.png", at).href]) {
        const img = await getImg(u, 1500);
        if (img) return img;
      }
    } catch (e) {}
  }
  return null;
};
const fromWikidata = async q => {
  try {
    const r = await timed(`https://www.wikidata.org/wiki/Special:EntityData/${q}.json`, 5000);
    const j = await r.json(), e = j.entities && j.entities[q], c = e && e.claims || {};
    for (const p of ["P8972", "P154"]) { // small logo image, then logo image
      const f = c[p] && c[p][0] && c[p][0].mainsnak.datavalue && c[p][0].mainsnak.datavalue.value;
      if (!f) continue;
      const img = await getImg(`https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(f)}?width=256`, 800);
      if (img) return img;
    }
  } catch (e) {}
  return null;
};
// No website known: find one by name (Google Places near the user), else take the best logo from an image search.
const SOCIAL = /(facebook|instagram|linktr|toasttab|square\.site|doordash|ubereats|grubhub|yelp|google|tiktok|x\.com|twitter)\./i;
const words = n => String(n || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(w => w && !/^(the|and|of|restaurant|grill|cafe)$/.test(w));
const siteByName = async (n, la, lo) => {
  const gk = process.env.GOOGLE_PLACES_KEY;
  if (!gk) return "";
  try {
    const body = { textQuery: n + " restaurant", maxResultCount: 5 };
    if (Number.isFinite(la) && Number.isFinite(lo)) body.locationBias = { circle: { center: { latitude: la, longitude: lo }, radius: 50000 } };
    const r = await timed("https://places.googleapis.com/v1/places:searchText", 6000, { method: "POST", headers: { "Content-Type": "application/json", "X-Goog-Api-Key": gk, "X-Goog-FieldMask": "places.displayName,places.websiteUri" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({})), w = words(n);
    for (const g of j.places || []) {
      const nm = words(g.displayName && g.displayName.text).join(" ");
      if (!g.websiteUri || !w.every(x => nm.includes(x))) continue;
      const h = new URL(g.websiteUri).hostname.replace(/^www\./, "");
      if (!SOCIAL.test(h)) return h;
    }
  } catch (e) {}
  return "";
};
const STOCK = /(shutterstock|istockphoto|gettyimages|alamy|dreamstime|123rf|depositphotos|vecteezy|freepik|pinterest|etsy|amazon|ebay|redbubble|teepublic)/i;
const byImageSearch = async n => {
  let list = null;
  try { list = await require("./_photos").imgSearch(n + " restaurant logo"); } catch (e) { list = null; }
  if (!list || !list.length) return null;
  const w = words(n);
  const scored = list.map(x => {
    if (!x.img || STOCK.test(x.host)) return null;
    const t = words((x.title || "") + " " + (x.host || "").replace(/\W/g, " ")).join(" ");
    if (!w.every(y => t.includes(y))) return null;
    let v = /logo/i.test(x.title + " " + x.img) ? 2 : 0;
    if (w.some(y => (x.host || "").replace(/\W/g, "").includes(y))) v += 2; // the restaurant's own site
    if (/\.png|\.webp/i.test(x.img)) v += 0.5;
    if (x.w && x.h) { const a = x.w / x.h; if (a > 2.2 || a < 0.45) v -= 1.5; if (Math.min(x.w, x.h) < 100) v -= 1; }
    return { x, v };
  }).filter(Boolean).sort((a, b) => b.v - a.v);
  for (const { x } of scored.slice(0, 4)) { const img = await getImg(x.img, 1500) || (x.thumb && await getImg(x.thumb, 1200)); if (img) return img; }
  return null;
};
module.exports = async (req, res) => {
  const n = String(req.query.n || "").trim().slice(0, 60), ll = String(req.query.ll || "").split(",").map(Number);
  if (n.length >= 2 && !req.query.d && !req.query.wd) {
    let img = null;
    const site = await siteByName(n, ll[0], ll[1]);
    if (site) img = await fromSite(site) || await getImg(`https://www.google.com/s2/favicons?domain=${site}&sz=256`, 1200);
    if (!img) img = await byImageSearch(n);
    if (!img) { res.setHeader("Cache-Control", "s-maxage=86400"); return res.status(404).end(); }
    res.setHeader("Content-Type", img.ct);
    res.setHeader("Cache-Control", "public, max-age=604800, s-maxage=2592000");
    return res.status(200).send(img.b);
  }
  const d = String(req.query.d || "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
  const wd = /^Q\d+$/.test(String(req.query.wd || "")) ? req.query.wd : "";
  const okD = /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d);
  if (!okD && !wd) return res.status(400).end();
  let img = null;
  if (okD) img = await fromSite(d);
  if (!img && wd) img = await fromWikidata(wd);
  if (!img && okD) img = await getImg(`https://www.google.com/s2/favicons?domain=${d}&sz=256`, 1200);
  if (!img) { res.setHeader("Cache-Control", "s-maxage=86400"); return res.status(404).end(); }
  res.setHeader("Content-Type", img.ct);
  res.setHeader("Cache-Control", "public, max-age=604800, s-maxage=2592000");
  res.status(200).send(img.b);
};
