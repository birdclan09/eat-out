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
// Pixel width of a PNG/JPEG/GIF/WebP (0 if unknown), so sharp logos win over tiny ones.
const widthOf = b => {
  try {
    if (b[0] === 0x89 && b[1] === 0x50) return b.readUInt32BE(16);
    if (b[0] === 0x47 && b[1] === 0x49) return b.readUInt16LE(6);
    if (b.slice(0, 4).toString() === "RIFF") { const t = b.slice(12, 16).toString(); if (t === "VP8X") return 1 + b.readUIntLE(24, 3); if (t === "VP8 ") return b.readUInt16LE(26) & 0x3fff; if (t === "VP8L") return 1 + (((b[22] & 0x3f) << 8) | b[21]); }
    if (b[0] === 0xff && b[1] === 0xd8) { let i = 2; while (i < b.length) { if (b[i] !== 0xff) return 0; const m = b[i + 1], L = b.readUInt16BE(i + 2); if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return b.readUInt16BE(i + 7); i += 2 + L; } }
  } catch (e) {}
  return 0;
};
const fromSite = async (d, wantW = 0) => {
  let best = null;
  for (const base of [`https://${d}/`, `https://www.${d}/`]) {
    try {
      const r = await timed(base, 5000, { headers: { Accept: "text/html" } });
      if (!r.ok) continue;
      const html = (await r.text()).slice(0, 300000), at = r.url || base;
      for (const u of [...iconLinks(html, at).slice(0, 4), new URL("/apple-touch-icon.png", at).href]) {
        const img = await getImg(u, 1500);
        if (!img) continue;
        img.w = widthOf(img.b);
        if (img.w >= wantW) return img;
        if (!best || img.w > best.w) best = img;
      }
      if (best) return best;
    } catch (e) {}
  }
  return best;
};
// The restaurant's name logo from its own home page: schema.org "logo", then a header/brand image marked as a logo or named after the place.
const logoCands = (html, base, n) => {
  const out = [], abs = u => { try { return new URL(String(u).replace(/&amp;/g, "&").trim(), base).href; } catch (e) { return ""; } };
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    for (const x of m[1].matchAll(/"logo"\s*:\s*(?:\{[^}]*?"(?:url|contentUrl)"\s*:\s*)?"([^"]+)"/gi)) out.push({ u: abs(x[1]), why: "schema" });
  }
  for (const m of html.matchAll(/<meta[^>]+(?:property|itemprop|name)=["'](?:og:logo|logo)["'][^>]*>/gi)) { const c = (m[0].match(/content=["']([^"']+)/i) || [])[1]; if (c) out.push({ u: abs(c), why: "meta" }); }
  const head = (html.match(/<header\b[\s\S]*?<\/header>/i) || [""])[0];
  const imgs = (h, where) => {
    for (const m of h.matchAll(/<img\b[^>]*>/gi)) {
      const t = m[0], at = k => (t.match(new RegExp("\\s" + k + "\\s*=\\s*[\"']([^\"']*)", "i")) || [])[1] || "";
      const src = at("data-src") || at("data-lazy-src") || at("data-image") || (at("srcset").split(",").pop() || "").trim().split(/\s+/)[0] || at("src");
      if (!src || /^data:/i.test(src)) continue;
      const tag = (at("class") + " " + at("id") + " " + at("alt") + " " + src).toLowerCase();
      const named = at("alt") && sameName(n, at("alt"));
      if (/logo|brand|site-title|custom-logo/.test(tag) || named) out.push({ u: abs(src), why: where + (named ? "-alt" : "-logo") });
    }
  };
  imgs(head, "header");
  imgs(html.slice(0, 120000), "page");
  // A logo made for dark backgrounds (white text) is invisible on a white tile: try the usual dark-text file names first.
  const LIGHT = /(on[-_]?dark|[-_]white|[-_]light|[-_]inverse|[-_]reversed?|[-_]knockout)(?=[-_.])/i;
  for (let i = out.length - 1; i >= 0; i--) {
    const u = out[i].u; if (!LIGHT.test(u)) continue;
    const g = [u.replace(/on([-_]?)dark/i, "on$1light"), u.replace(/([-_])white/i, "$1black"), u.replace(/([-_])white/i, "$1dark"), u.replace(/([-_])light/i, "$1dark"), u.replace(/([-_])(inverse|reversed?|knockout)/i, ""), u.replace(LIGHT, "")].filter(x => x !== u);
    out.splice(i, 0, ...g.map(x => ({ u: x, why: out[i].why + "-darkvariant" })));
  }
  const seen = new Set();
  return out.filter(c => c.u && !seen.has(c.u) && seen.add(c.u) && !/sprite|placeholder|loader|spinner|favicon|apple-touch|payment|visa|mastercard|doordash|ubereats|grubhub|yelp|facebook|instagram|google/i.test(c.u)).slice(0, 10);
};
// Is an SVG drawn only in very light colors (white logo for dark backgrounds)?
const svgIsLight = t => {
  const cs = [...t.matchAll(/(?:fill|stroke|stop-color|color)\s*[:=]\s*["']?\s*(#[0-9a-f]{3,8}|rgba?\([^)]*\)|white|black)/gi)].map(m => m[1].toLowerCase()).filter(c => !/none|transparent/.test(c));
  if (!cs.length) return false;
  const lum = c => { if (c === "white") return 1; if (c === "black") return 0; let r, g, b; if (c[0] === "#") { let h = c.slice(1); if (h.length <= 4) h = h.split("").map(x => x + x).join(""); r = parseInt(h.slice(0, 2), 16); g = parseInt(h.slice(2, 4), 16); b = parseInt(h.slice(4, 6), 16); } else { [r, g, b] = (c.match(/[\d.]+/g) || [0, 0, 0]).map(Number); } return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255; };
  return cs.every(c => lum(c) > 0.82);
};
// Put a light logo on a dark rounded square so it can be seen on the app's white tiles.
const onDark = img => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100"><rect width="100" height="100" fill="#1f1f1d"/><image x="10" y="10" width="80" height="80" preserveAspectRatio="xMidYMid meet" href="data:${img.ct.split(";")[0]};base64,${img.b.toString("base64")}" xlink:href="data:${img.ct.split(";")[0]};base64,${img.b.toString("base64")}"/></svg>`;
  return { b: Buffer.from(svg), ct: "image/svg+xml", w: 0, why: (img.why || "") + "-ondark" };
};
const logoFromSite = async (d, n, dbg) => {
  for (const base of [`https://${d}/`, `https://www.${d}/`]) {
    try {
      const r = await timed(base, 5000, { headers: { Accept: "text/html" } });
      if (!r.ok) continue;
      const html = (await r.text()).slice(0, 400000), c = logoCands(html, r.url || base, n);
      if (dbg) dbg.cands = c;
      for (const x of c) {
        const img = await getImg(x.u, 300);
        if (!img) continue;
        img.w = widthOf(img.b);
        if (img.w && img.w < 48) continue;
        img.why = x.why;
        const light = /svg/.test(img.ct) ? svgIsLight(img.b.toString("utf8")) : /(on[-_]?dark|[-_]white|[-_]inverse|[-_]reversed?|[-_]knockout)(?=[-_.])/i.test(x.u);
        return light ? onDark(img) : img;
      }
      return null;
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
      const img = await getImg(`https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(f)}?width=512`, 800);
      if (img) return img;
    }
  } catch (e) {}
  return null;
};
// No website known: find one by name (Google Places near the user), else take the best logo from an image search.
const SOCIAL = /(facebook|instagram|linktr|toasttab|square\.site|doordash|ubereats|grubhub|yelp|google|tiktok|x\.com|twitter)\./i;
// Name words for matching: possessives dropped ("Lolo's" -> "lolo"), accents and punctuation removed, filler words and single letters skipped.
const words = n => String(n || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/['\u2019`]s\b/g, "").replace(/['\u2019`]/g, "").replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(w => w.length > 1 && !/^(the|and|of|restaurant|restaurants|grill|cafe|co|llc|inc)$/.test(w));
const stem = w => w.length > 3 ? w.replace(/(es|s)$/, "") : w;
// Does text `got` name the same place as `want`? Every key word must appear (plural or not); with 3+ words one may be missing if the first word is there.
const sameName = (want, got) => {
  const w = words(want).map(stem), g = " " + words(got).map(stem).join(" ") + " ", gj = g.replace(/ /g, "");
  if (!w.length) return false;
  const hit = w.filter(x => g.includes(" " + x + " ") || (x.length >= 4 && gj.includes(x)));
  return hit.length === w.length || (w.length >= 3 && hit.length >= w.length - 1 && hit[0] === w[0]);
};
const siteByName = async (n, la, lo) => {
  const gk = process.env.GOOGLE_PLACES_KEY;
  if (!gk) return "";
  try {
    const body = { textQuery: n + " restaurant", maxResultCount: 5 };
    if (Number.isFinite(la) && Number.isFinite(lo)) body.locationBias = { circle: { center: { latitude: la, longitude: lo }, radius: 50000 } };
    const r = await timed("https://places.googleapis.com/v1/places:searchText", 6000, { method: "POST", headers: { "Content-Type": "application/json", "X-Goog-Api-Key": gk, "X-Goog-FieldMask": "places.displayName,places.websiteUri" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    for (const g of j.places || []) {
      if (!g.websiteUri || !sameName(n, g.displayName && g.displayName.text)) continue;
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
    if (!sameName(n, (x.title || "") + " " + (x.host || "").replace(/\W/g, " "))) return null;
    // Only the restaurant's own site, and only images labeled as a logo: photos of signs, menus and old logos on review sites are skipped.
    const hj = (x.host || "").toLowerCase().replace(/\W/g, "");
    if (!w.filter(y => y.length >= 3).some(y => hj.includes(y))) return null;
    if (!/logo|brand|icon/i.test((x.title || "") + " " + (x.img || ""))) return null;
    if (x.w && x.h && (x.w / x.h > 1.8 || x.w / x.h < 0.55)) return null;
    let v = /logo/i.test(x.title + " " + x.img) ? 2 : 0;
    if (w.some(y => (x.host || "").replace(/\W/g, "").includes(y))) v += 2; // the restaurant's own site
    if (/\.png|\.webp/i.test(x.img)) v += 0.5;
    if (x.w && x.h) { const a = x.w / x.h; if (a > 2.2 || a < 0.45) v -= 1.5; const m = Math.min(x.w, x.h); v += m < 150 ? -1.5 : m < 300 ? -0.5 : 0.5; }
    return { x, v };
  }).filter(Boolean).sort((a, b) => b.v - a.v);
  for (const { x } of scored.slice(0, 4)) { const img = await getImg(x.img, 1500) || (x.thumb && await getImg(x.thumb, 1200)); if (img) return img; }
  return null;
};
// Wikidata item for a restaurant brand by name (only items that have a logo and read like a food business).
const wdByName = async n => {
  try {
    const r = await timed(`https://www.wikidata.org/w/api.php?action=wbsearchentities&format=json&language=en&type=item&limit=5&search=${encodeURIComponent(n)}`, 5000);
    const j = await r.json(), w = words(n).map(stem).join(" ");
    for (const e of j.search || []) {
      if (!/restaurant|fast[- ]food|food|coffee|pizza|bakery|chain|franchise|diner|grill|burger|chicken|sandwich|taco|smoothie|juice/i.test(e.description || "")) continue;
      const l = words(e.label).map(stem).join(" ");
      if (l !== w && !(l.startsWith(w + " ") && words(e.label).length - words(n).length <= 1)) continue;
      return e.id;
    }
  } catch (e) {}
  return "";
};
// Never let one slow source eat the whole time limit: give each a cap and resolve to null when it runs out.
const cap = (p, ms) => Promise.race([Promise.resolve(p).catch(() => null), new Promise(r => setTimeout(() => r(null), ms))]);
module.exports = async (req, res) => {
  const n = String(req.query.n || "").trim().slice(0, 60), ll = String(req.query.ll || "").split(",").map(Number);
  if (req.query.debug && n.length >= 2) {
    // Diagnostic: report what each logo source returns for this name, as JSON.
    const out = { name: n, words: words(n) }, t0 = Date.now(), sz = x => x ? { bytes: x.b.length, type: x.ct, w: widthOf(x.b) } : null;
    const gk = process.env.GOOGLE_PLACES_KEY;
    try {
      const body = { textQuery: n + " restaurant", maxResultCount: 5 };
      if (Number.isFinite(ll[0])) body.locationBias = { circle: { center: { latitude: ll[0], longitude: ll[1] }, radius: 50000 } };
      const r = await timed("https://places.googleapis.com/v1/places:searchText", 6000, { method: "POST", headers: { "Content-Type": "application/json", "X-Goog-Api-Key": gk || "", "X-Goog-FieldMask": "places.displayName,places.websiteUri" }, body: JSON.stringify(body) });
      const pj = await r.json(); out.placesStatus = r.status; out.hasKey = !!gk; if (pj.error) out.placesError = pj.error.message || pj.error.status;
      out.places = (pj.places || []).map(g => ({ name: g.displayName && g.displayName.text, web: g.websiteUri || "", match: sameName(n, g.displayName && g.displayName.text) }));
    } catch (e) { out.places = String(e); }
    const st = req.query.site || await siteByName(n, ll[0], ll[1]); out.site = st;
    if (st) {
      const pages = [];
      for (const base of [`https://${st}/`, `https://www.${st}/`]) {
        try { const r = await timed(base, 5000, { headers: { Accept: "text/html" } }); const html = r.ok ? (await r.text()).slice(0, 300000) : ""; pages.push({ base, status: r.status, final: r.url, icons: [...html.matchAll(/<link\b[^>]*>/gi)].map(m => m[0]).filter(t => /icon/i.test(t)).slice(0, 8) }); } catch (e) { pages.push({ base, error: String(e).slice(0, 120) }); }
      }
      out.pages = pages;
      { const dbg = {}; const hl = await cap(logoFromSite(st, n, dbg), 12000); out.headerLogo = hl ? { ...sz(hl), why: hl.why } : null; out.headerCands = dbg.cands || null; }
      out.fromSite = sz(await cap(fromSite(st, 256), 12000));
      out.favicon = sz(await cap(getImg(`https://www.google.com/s2/favicons?domain=${st}&sz=256`, 1200), 6000));
    }
    out.wikidata = await cap(wdByName(n), 6000);
    try { const list = await require("./_photos").imgSearch(n + " restaurant logo"); out.imageSearch = (list || []).slice(0, 8).map(x => ({ host: x.host, title: (x.title || "").slice(0, 80), w: x.w, h: x.h })); } catch (e) { out.imageSearch = String(e); }
    out.imageSearchPick = sz(await cap(byImageSearch(n), 14000));
    out.ms = Date.now() - t0;
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json(out);
  }
  if (n.length >= 2 && !req.query.d && !req.query.wd) {
    // All sources start at once (website icon, Wikidata logo, image search); the best one that answers in time wins.
    const siteP = cap(siteByName(n, ll[0], ll[1]), 6000);
    const siP = siteP.then(st => st ? cap(fromSite(st, 256), 9000) : null);
    const favP = siteP.then(st => st ? cap(getImg(`https://www.google.com/s2/favicons?domain=${st}&sz=256`, 1200), 6000) : null);
    const wdP = cap(Promise.resolve(siteP).then(() => wdByName(n)).then(q => q ? fromWikidata(q) : null), 10000);
    const isP = cap(byImageSearch(n), 16000);
    // A website was found: send the browser to Brandfetch for the brand's symbol (not its square "icon", which is the social avatar and can be a promo graphic) (it must load from their CDN).
    // If Brandfetch has no logo the app asks again with nobf=1 and gets the best one found here instead.
    // Brandfetch only for known brands (a Wikidata entry with a logo): for small local places it just stores the site's tiny icon.
    const st0 = await siteP, wdq = await cap(wdByName(n), 5000);
    if (st0 && wdq && !req.query.nobf && !SOCIAL.test(st0)) {
      const dom = st0.split(".").slice(-2).join(".");
      res.setHeader("Cache-Control", "public, max-age=86400, s-maxage=604800");
      return res.redirect(302, `https://cdn.brandfetch.io/domain/${encodeURIComponent(dom)}/w/192/h/192/fallback/404/symbol?c=${process.env.BRANDFETCH_CLIENT_ID || "1idV1osLGLw2CjgZvWv"}`);
    }
    let img = null;
    const lg = st0 ? await cap(logoFromSite(st0, n), 10000) : null;
    if (lg) img = lg;
    const si = img ? null : await siP;
    if (!img && si && si.w >= 256) img = si;
    if (!img) img = await wdP;
    if (!img) img = await isP;
    if (!img) img = si || await favP;
    if (!img) { res.setHeader("Cache-Control", "s-maxage=3600"); return res.status(404).end(); }
    res.setHeader("Content-Type", img.ct);
    res.setHeader("Cache-Control", "public, max-age=604800, s-maxage=2592000");
    return res.status(200).send(img.b);
  }
  const d = String(req.query.d || "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
  const wd = /^Q\d+$/.test(String(req.query.wd || "")) ? req.query.wd : "";
  const okD = /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d);
  if (!okD && !wd) return res.status(400).end();
  // Sharpest first: a large app icon from the site, then the vector logo on Wikidata (drawn at 512 px), then whatever the site has.
  let img = null, site = null;
  const nm = String(req.query.n || "").trim().slice(0, 60);
  if (okD && nm.length >= 2) img = await cap(logoFromSite(d, nm), 10000);
  if (!img && okD) { site = await cap(fromSite(d, 256), 12000); if (site && site.w >= 256) img = site; }
  if (!img) { const q = wd || (nm.length >= 2 ? await cap(wdByName(nm), 5000) : ""); if (q) img = await cap(fromWikidata(q), 8000); }
  if (!img && site) img = site;
  if (!img && okD) img = await cap(getImg(`https://www.google.com/s2/favicons?domain=${d}&sz=256`, 1200), 6000);
  if (!img && nm.length >= 2) img = await cap(byImageSearch(nm), 14000);
  if (!img) { res.setHeader("Cache-Control", "s-maxage=3600"); return res.status(404).end(); }
  res.setHeader("Content-Type", img.ct);
  res.setHeader("Cache-Control", "public, max-age=604800, s-maxage=2592000");
  res.status(200).send(img.b);
};
