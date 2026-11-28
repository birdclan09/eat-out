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
module.exports = async (req, res) => {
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
