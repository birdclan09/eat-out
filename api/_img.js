// Shared copy of menu food photos. The phone asks /api/img?u=<photo url>; Vercel's cache keeps the answer for a year,
// so after one person's phone loads a photo every other user gets it from the cache, not from the restaurant's site.
// Only photo addresses already saved in data/photos.json are served, so this can't be used to fetch anything else.
const { readMenus } = require("./_gh");
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const bad = h => /^(localhost|0\.0\.0\.0|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1)/i.test(h) || !h.includes(".");
const MAXB = 4 * 1024 * 1024; // Vercel functions can return at most 4.5 MB
let OK = null, okT = 0;
async function allowed(u) {
  if (!OK || Date.now() - okT > 300000 || !OK.has(u)) {
    const { menus } = await readMenus("data/photos.json");
    const s = new Set();
    for (const r of Object.values(menus || {})) for (const m of [r.p, r.th]) for (const v of Object.values(m || {})) if (v) s.add(v);
    OK = s; okT = Date.now();
  }
  return OK.has(u);
}
module.exports = async (req, res) => {
  const u = String((req.query || {}).u || "");
  const miss = (code, age) => { res.setHeader("Cache-Control", `public, s-maxage=${age}`); return res.status(code).end(); };
  let url; try { url = new URL(u); } catch (e) { return miss(400, 3600); }
  if (!/^https?:$/.test(url.protocol) || bad(url.hostname)) return miss(400, 3600);
  try { if (!(await allowed(u))) return miss(404, 300); } catch (e) { res.setHeader("Cache-Control", "no-store"); return res.status(503).end(); }
  try {
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), 12000);
    const r = await fetch(u, { headers: { "User-Agent": UA, Accept: "image/avif,image/webp,image/*,*/*;q=0.8" }, signal: ac.signal, redirect: "follow" });
    const ct = (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!r.ok || !/^image\//.test(ct) || /svg/.test(ct)) { clearTimeout(t); return miss(404, 3600); }
    const b = Buffer.from(await r.arrayBuffer()); clearTimeout(t);
    if (b.length > MAXB) { res.setHeader("Cache-Control", "public, s-maxage=86400"); return res.redirect(302, u); }
    res.setHeader("Content-Type", ct);
    res.setHeader("Cache-Control", "public, max-age=31536000, s-maxage=31536000, immutable");
    return res.status(200).send(b);
  } catch (e) { return miss(404, 600); }
};
