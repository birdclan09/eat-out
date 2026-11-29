// Shared copy of menu food photos. The phone asks /api/img?u=<photo url>; Vercel's cache keeps the answer for a year,
// so after one person's phone loads a photo every other user gets it from the cache, not from the restaurant's site.
// Only photo addresses already saved in data/photos.json are served, so this can't be used to fetch anything else.
// Permanent shared copy: when a Vercel Blob store is connected (BLOB_READ_WRITE_TOKEN), each photo is saved there once
// and read from there afterwards. Order for a phone: its own copy (sw.js) -> Vercel cache -> Blob -> the original website.
const { readMenus } = require("./_gh");
const crypto = require("crypto");
let B = null; try { B = require("@vercel/blob"); } catch (e) {}
const useBlob = () => !!(B && process.env.BLOB_READ_WRITE_TOKEN);
let ACC = null; // "public" or "private", learned from the store on first use
const accs = () => ACC ? [ACC, ACC === "public" ? "private" : "public"] : ["public", "private"];
const keyOf = u => "food/" + crypto.createHash("sha1").update(u).digest("hex");
async function toBuf(st) { const c = []; const rd = st.getReader(); for (;;) { const { done, value } = await rd.read(); if (done) break; c.push(Buffer.from(value)); } return Buffer.concat(c); }
async function blobGet(key) {
  let lastErr = null;
  for (const a of accs()) {
    try { const r = await B.get(key, { access: a }); ACC = a; if (!r || r.statusCode !== 200) return null; return { b: await toBuf(r.stream), ct: r.blob.contentType }; }
    catch (e) { if (e && /not ?found/i.test(e.name + e.message)) { return null; } lastErr = e; }
  }
  if (lastErr) throw lastErr; return null;
}
async function blobPut(key, b, ct) {
  for (const a of accs()) {
    try { await B.put(key, b, { access: a, addRandomSuffix: false, allowOverwrite: true, contentType: ct, cacheControlMaxAge: 31536000 }); ACC = a; return true; } catch (e) {}
  }
  return false;
}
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
  const send = (b, ct) => { res.setHeader("Content-Type", ct); res.setHeader("Cache-Control", "public, max-age=31536000, s-maxage=31536000, immutable"); return res.status(200).send(b); };
  const key = keyOf(u);
  if (useBlob()) { try { const hit = await blobGet(key); if (hit && hit.b.length && hit.b.length <= MAXB) { res.setHeader("X-Photo-From", "blob"); return send(hit.b, hit.ct || "image/jpeg"); } } catch (e) { res.setHeader("X-Blob-Error", String(e && e.message || e).slice(0, 120)); } }
  try {
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), 12000);
    const r = await fetch(u, { headers: { "User-Agent": UA, Accept: "image/avif,image/webp,image/*,*/*;q=0.8" }, signal: ac.signal, redirect: "follow" });
    const ct = (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!r.ok || !/^image\//.test(ct) || /svg/.test(ct)) { clearTimeout(t); return miss(404, 3600); }
    const b = Buffer.from(await r.arrayBuffer()); clearTimeout(t);
    if (useBlob()) res.setHeader("X-Photo-Saved", String(await blobPut(key, b, ct)));
    if (b.length > MAXB) { res.setHeader("Cache-Control", "public, s-maxage=86400"); return res.redirect(302, u); }
    res.setHeader("X-Photo-From", "origin");
    return send(b, ct);
  } catch (e) { return miss(404, 600); }
};
