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
const logoCands = (html, base, n, top) => {
  const out = [], abs = u => { try { return new URL(String(u).replace(/&amp;/g, "&").trim(), base).href; } catch (e) { return ""; } };
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    for (const x of m[1].matchAll(/"logo"\s*:\s*(?:\{[^}]*?"(?:url|contentUrl)"\s*:\s*)?"([^"]+)"/gi)) out.push({ u: abs(x[1]), why: "schema" });
  }
  for (const m of html.matchAll(/<meta[^>]+(?:property|itemprop|name)=["'](?:og:logo|logo)["'][^>]*>/gi)) { const c = (m[0].match(/content=["']([^"']+)/i) || [])[1]; if (c) out.push({ u: abs(c), why: "meta" }); }
  const head = (html.match(/<header\b[\s\S]*?<\/header>/i) || [""])[0];
  const imgs = (h, where) => {
    for (const m of h.matchAll(/<img\b[^>]*>/gi)) {
      const t = m[0], at = k => (t.match(new RegExp("\\s" + k + "\\s*=\\s*[\"']([^\"']*)", "i")) || [])[1] || "";
      const src = at("data-src") || at("data-lazy-src") || at("data-image") || (at("srcset").split(/,\s+/).pop() || "").trim().split(/\s+/)[0] || at("src");
      if (!src || /^data:/i.test(src)) continue;
      const tag = (at("class") + " " + at("id") + " " + at("alt") + " " + src).toLowerCase();
      const named = at("alt") && sameName(n, at("alt"));
      if (/logo|brand|site-title|custom-logo/.test(tag) || named) out.push({ u: abs(src), why: where + (named ? "-alt" : "-logo") });
    }
  };
  imgs(head, "header");
  imgs(html.slice(Math.max(0, html.search(/<body\b/i)), Math.max(0, html.search(/<body\b/i)) + 300000), "page");
  if (top) {
    const bi = html.search(/<body\b/i), body = html.slice(Math.max(0, bi), Math.max(0, bi) + 600000); let i = 0;
    for (const m of body.matchAll(/<img\b[^>]*>/gi)) {
      const t = m[0], at = k => (t.match(new RegExp("\\s" + k + "\\s*=\\s*[\"']([^\"']*)", "i")) || [])[1] || "";
      const src = at("data-src") || at("data-lazy-src") || (at("srcset").split(/,\s+/).pop() || "").trim().split(/\s+/)[0] || at("src");
      if (!src || /^data:/i.test(src)) continue;
      out.push({ u: abs(src), why: "page-top" }); if (++i >= 6) break;
    }
  }
  // A logo made for dark backgrounds (white text) is invisible on a white tile: try the usual dark-text file names first.
  const LIGHT = /(on[-_]?dark|[-_]white|[-_]light|[-_]inverse|[-_]reversed?|[-_]knockout)(?=[-_.])/i;
  for (let i = out.length - 1; i >= 0; i--) {
    const u = out[i].u; if (!LIGHT.test(u)) continue;
    const g = [u.replace(/on([-_]?)dark/i, "on$1light"), u.replace(/([-_])white/i, "$1black"), u.replace(/([-_])white/i, "$1dark"), u.replace(/([-_])light/i, "$1dark"), u.replace(/([-_])(inverse|reversed?|knockout)/i, ""), u.replace(LIGHT, "")].filter(x => x !== u);
    out.splice(i, 0, ...g.map(x => ({ u: x, why: out[i].why + "-darkvariant" })));
  }
  for (const c of out) if (/wixstatic\.com/.test(c.u)) c.u = c.u.replace(/,enc_avif/g, "").replace(/,blur_\d+/g, "").replace(/\/fill\/w_(\d+),h_(\d+)/, (m, w, h) => +w < 256 ? `/fill/w_${Math.round(256 * w / Math.max(w, h))},h_${Math.round(256 * h / Math.max(w, h))}` : m);
  const seen = new Set();
  return out.filter(c => c.u && !seen.has(c.u) && seen.add(c.u) && !/sprite|placeholder|loader|spinner|favicon|apple-touch|payment|visa|mastercard|doordash|ubereats|grubhub|yelp|facebook|instagram|google/i.test(c.u)).slice(0, 14);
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
const logoFromSite = async (d, n, dbg, pick) => {
  for (const base of [`https://${d}/`, `https://www.${d}/`]) {
    try {
      const r = await timed(base, 5000, { headers: { Accept: "text/html" } });
      if (!r.ok) continue;
      const html = (await r.text()).slice(0, 3000000), c = logoCands(html, r.url || base, n, !!pick);
      if (dbg) dbg.cands = c;
      let tried = 0;
      if (pick && pick.log) pick.log("site:" + c.length + " candidates");
      for (const x of c) {
        let img = await getImg(x.u, 300);
        // Wix: if the resized address fails, the original upload.
        if (!img && /static\.wixstatic\.com\/media\//.test(x.u)) img = await getImg(x.u.replace(/(\/media\/[^/]+)\/v1\/.*$/, "$1"), 300);
        if (!img) { if (pick && pick.log) pick.log("site-load-fail " + x.why + " " + x.u.slice(0, 120)); continue; }
        img.w = widthOf(img.b);
        if (img.w && img.w < 48) { if (pick && pick.log) pick.log("site-too-small " + img.w + "px " + x.u.slice(0, 100)); continue; }
        img.why = x.why;
        const light = /svg/.test(img.ct) ? svgIsLight(img.b.toString("utf8")) : /(on[-_]?dark|[-_]white|[-_]inverse|[-_]reversed?|[-_]knockout)(?=[-_.])/i.test(x.u);
        const out = light ? onDark(img) : img;
        // With a check, a rejected candidate (a food photo marked as the logo) moves on to the next one instead of ending the step.
        if (!pick) return out;
        if (++tried > 8) return null;
        if (await pick(out)) return out;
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
  // Geoapify Places (OpenStreetMap data, free plan, no card on file): the nearest same-named place that lists a website.
  // The answer is kept in the shared cache by name (a chain's website is the same everywhere): 90 days when found, 7 days when not.
  const gk = process.env.GEOAPIFY_KEY, cache = require("./_cache"), ck = "site:" + words(n).map(stem).join(" ");
  const hit = ck.length > 5 ? await cache.get(ck) : null;
  if (hit && typeof hit.h === "string") return hit.h;
  if (!gk) return "";
  try {
    let u = `https://api.geoapify.com/v2/places?categories=catering&name=${encodeURIComponent(n)}&limit=10&apiKey=${gk}`;
    if (Number.isFinite(la) && Number.isFinite(lo)) u += `&filter=circle:${lo},${la},50000&bias=proximity:${lo},${la}`;
    const r = await timed(u, 6000), j = await r.json().catch(() => ({}));
    if (!r.ok) return "";
    for (const f of j.features || []) {
      const p = f.properties || {}, raw = (p.datasource && p.datasource.raw) || {};
      const w = p.website || raw.website || raw["contact:website"] || raw["brand:website"] || "";
      if (!w || !sameName(n, p.name)) continue;
      let h = ""; try { h = new URL(/^https?:/i.test(w) ? w : "https://" + w).hostname.replace(/^www\./, ""); } catch (e) { continue; }
      if (!SOCIAL.test(h)) { if (ck.length > 5) await cache.set(ck, { h }, 90 * cache.DAY); return h; }
    }
    if (ck.length > 5) await cache.set(ck, { h: "" }, 7 * cache.DAY);
  } catch (e) {}
  return "";
};
// The restaurant's website from a Google web search (Bright Data, then Serper): the first result that isn't a directory,
// delivery or social site and whose address or title carries the restaurant's name.
const DIR = /(yelp|tripadvisor|doordash|ubereats|grubhub|postmates|seamless|facebook|instagram|twitter|x\.com|tiktok|youtube|mapquest|google|apple\.com|yellowpages|zomato|opentable|restaurantguru|menupix|allmenus|menuweb|sirved|foursquare|wanderlog|restaurantji|chamberofcommerce|bbb\.org|nextdoor|linkedin|wikipedia|toasttab|square\.site|order\.online|slicelife|beyondmenu|menufy|clover)/i;
const siteBySearch1 = async (n, ll) => {
  siteBySearch1.err = ""; siteBySearch1.soft = false; // soft = the search itself failed (error, timeout, rate limit), so an empty answer says nothing about the restaurant
  const q = n + " restaurant" + (Number.isFinite(ll[0]) && ll[0] > 36.9 && ll[0] < 42.1 && ll[1] > -114.1 && ll[1] < -109 ? " Utah" : "");
  const pick = list => { for (const x of list || []) { let h = ""; try { h = new URL(x.link || x.url).hostname.replace(/^www\./, "").toLowerCase(); } catch (e) { continue; }
    if (DIR.test(h)) continue; const hj = h.replace(/\W/g, " ");
    if (sameName(n, hj) || sameName(n, x.title || "") && (words(n).filter(y => y.length >= 3).some(y => h.replace(/\W/g, "").includes(y)) || (words(n).length >= 2 && h.split(".")[0] === words(n).map(y => y[0]).join("")))) return h; } return ""; };
  try {
    if (process.env.BRIGHTDATA_KEY) {
      const u = "https://www.google.com/search?q=" + encodeURIComponent(q) + "&gl=us&hl=en&brd_json=1";
      const r = await timed("https://api.brightdata.com/request", 14000, { method: "POST", headers: { Authorization: "Bearer " + process.env.BRIGHTDATA_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ zone: process.env.BRIGHTDATA_ZONE || "serp_api1", url: u, format: "raw" }) });
      // Bright Data can answer 200 in a few shapes: parsed JSON (organic list under a few possible names) or plain page HTML. Read all of them.
      const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {}
      let list = j && (j.organic || j.organic_results || j.results || j.web_results || (j.body && j.body.organic));
      if (!Array.isArray(list)) {
        list = [...t.matchAll(/href="(https?:\/\/[^"#]+)"/g)].map(m => ({ link: m[1].replace(/&amp;/g, "&") })).filter(x => { try { return !/(^|\.)google\./i.test(new URL(x.link).hostname); } catch (e) { return false; } });
      }
      const h = pick(list); if (h) return h;
      if (!list.length) siteBySearch1.soft = true;
      siteBySearch1.err = "brightdata " + r.status + (j ? ": json keys " + Object.keys(j).slice(0, 8).join(",") : ": not json: " + t.slice(0, 160).replace(/\s+/g, " ")) + "; " + list.length + " links, none matched: " + list.slice(0, 9).map(x => { let h = "?"; try { h = new URL(x.link || x.url).hostname.replace(/^www\./, ""); } catch (e) {} return h + " [" + Object.keys(x).slice(0, 6).join("/") + "] " + String(x.display_link || x.title || "").slice(0, 40) + " " + String(x.link || x.url || "").slice(0, 60); }).join(" || ");
    }
    if (process.env.SERPER_KEY) {
      const r = await timed("https://google.serper.dev/search", 8000, { method: "POST", headers: { "X-API-KEY": process.env.SERPER_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ q, num: 10, gl: "us" }) });
      const j = await r.json().catch(() => null), h = j && pick(j.organic); if (h) return h;
    }
  } catch (e) { siteBySearch1.err = String(e.message || e).slice(0, 120); siteBySearch1.soft = true; }
  return "";
};
// Bright Data refuses a repeat of a query that just failed ("try again after 15 seconds") and sometimes times out: one retry after a pause.
const siteBySearch = async (n, ll) => {
  let h = await siteBySearch1(n, ll);
  if (!h && siteBySearch1.soft) { await new Promise(r => setTimeout(r, 16000)); h = await siteBySearch1(n, ll); }
  siteBySearch.err = siteBySearch1.err; siteBySearch.soft = siteBySearch1.soft; return h;
};
const STOCK = /(shutterstock|istockphoto|gettyimages|alamy|dreamstime|123rf|depositphotos|vecteezy|freepik|pinterest|etsy|amazon|ebay|redbubble|teepublic)/i;
// With the AI check (pick): a real web image search for the logo. Every result that names the restaurant is a candidate and the
// check decides, trying up to 6 per search; a second search adds the website. Without the check, the strict rules below.
const byImageSearchChecked = async (n, st, pick) => {
  const qs = [n + " logo", st ? n + " " + st + " logo" : n + " restaurant logo"], seen = new Set(), base = st ? st.split(".").slice(-2).join(".") : "";
  for (const q of qs) {
    let list = null;
    try { list = await require("./_photos").imgSearch(q); } catch (e) { list = null; }
    if (!list || !list.length) continue;
    const scored = list.map(x => {
      if (!x.img || seen.has(x.img) || STOCK.test(x.host || "")) return null;
      const host = String(x.host || "").toLowerCase(), mine = base && host.endsWith(base);
      if (!mine && !sameName(n, (x.title || "") + " " + host.replace(/\W/g, " "))) return null;
      if (x.w && x.h && (x.w / x.h > 2.5 || x.w / x.h < 0.4)) return null;
      let v = (mine ? 3 : 0) + (/logo/i.test((x.title || "") + " " + x.img) ? 2 : 0) + (/\.png|\.svg|\.webp/i.test(x.img) ? 0.5 : 0);
      if (x.w && x.h) v += Math.min(x.w, x.h) < 100 ? -1.5 : 0;
      return { x, v };
    }).filter(Boolean).sort((a, b) => b.v - a.v);
    let tried = 0;
    for (const { x } of scored) {
      if (tried >= 6) break; seen.add(x.img);
      const img = await getImg(x.img, 1500) || (x.thumb && await getImg(x.thumb, 1200)); if (!img) continue;
      tried++; img.why = "search:" + (x.host || "");
      if (await pick(img)) {
        // A big original can't be stored for phones; the search's own small copy of the same picture is plenty for an icon.
        if (img.b.length > 500000 && x.thumb) { const t = await getImg(x.thumb, 1200); if (t && t.b.length <= 500000) { t.why = img.why; return t; } }
        return img;
      }
    }
  }
  return null;
};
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
// Website for the live logo lookup: Geoapify first, then the web-search step (Bright Data free tier, then Serper), saved in the shared cache so each name is searched once.
// A miss is only remembered for 2 days, because an empty answer can also mean the search quota ran out.
const siteOrSearch = async (n, la, lo) => {
  const st = await siteByName(n, la, lo);
  if (st) return st;
  const cache = require("./_cache"), ck = "sitesr2:" + words(n).map(stem).join(" ");
  const hit = ck.length > 7 ? await cache.get(ck) : null;
  if (hit && typeof hit.h === "string") return hit.h;
  const h = await siteBySearch(n, [la, lo]);
  if (ck.length > 7 && (h || !siteBySearch.soft)) await cache.set(ck, { h }, (h ? 90 : 2) * cache.DAY); // a failed search is never remembered
  return h;
};
const live = async (req, res) => {
  const n = String(req.query.n || "").trim().slice(0, 60), ll = String(req.query.ll || "").split(",").map(Number);
  if (req.query.debug && n.length >= 2) {
    // Diagnostic: report what each logo source returns for this name, as JSON.
    const out = { name: n, words: words(n) }, t0 = Date.now(), sz = x => x ? { bytes: x.b.length, type: x.ct, w: widthOf(x.b) } : null;
    out.hasKey = !!process.env.GEOAPIFY_KEY;
    const st = req.query.site || await siteByName(n, ll[0], ll[1]); out.site = st; out.siteSearch = await cap(siteBySearch(n, ll), 40000); out.siteSearchErr = siteBySearch.err || null;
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
    const siteP = cap(siteOrSearch(n, ll[0], ll[1]), 45000);
    const siP = siteP.then(st => st ? cap(fromSite(st, 256), 9000) : null);
    const favP = siteP.then(st => st ? cap(getImg(`https://www.google.com/s2/favicons?domain=${st}&sz=256`, 1200), 6000) : null);
    const wdP = cap(Promise.resolve(siteP).then(() => wdByName(n)).then(q => q ? fromWikidata(q) : null), 10000);
    const isP = siteP.then(st => st ? null : cap(byImageSearch(n), 16000)); // after the website step, so the two searches never hit Bright Data at once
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
    if (!img) img = await isP || (st0 ? await cap(byImageSearch(n), 16000) : null);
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

// ---------- Shared, confirmed logos (one record per restaurant, re-checked once a year) ----------
// Record (Upstash hash "logos", field = restaurant key): { n, src, d, v, c, skip, rp, why, ai, rej }
//   ai = rule version the AI check ran under (0 = not checked); rej = candidates the check turned down.
//   src: "bf-symbol" / "bf-icon" (load from Brandfetch's CDN, which must not be copied), "own" (picture found by this app,
//   saved once in Vercel Blob and served from /api/logo?lk=<key>), or "none" (nothing usable: the app shows its letter tile).
//   c = date checked; it is not looked up again for a year. skip = sources reported wrong (never used again for this place).
//   rp = last "Report wrong logo"; one report per restaurant per week.
// GET ?list=1          -> { logos: { key: record } } (all records, for phones to load at start)
// GET ?r=1&n=&d=&wd=&b=&ll= -> the record, looked up first if missing or over a year old
// GET ?lk=<key>&v=     -> the saved picture (immutable; v changes when the logo changes)
// POST {report:1, n, d, wd, b, ll} (signed in) -> looks again, skipping the current source
const db = require("./_db");
let BL = null; try { BL = require("@vercel/blob"); } catch (e) {}
const useBlob = () => !!(BL && process.env.BLOB_READ_WRITE_TOKEN);
let ACC = null; const accs = () => ACC ? [ACC, ACC === "public" ? "private" : "public"] : ["public", "private"];
const YEAR = 365 * 864e5, WEEK = 7 * 864e5;
const keyOf = n => String(n || "").toLowerCase().replace(/[^a-z0-9]/g, "");
async function toBuf(st) { const c = []; const rd = st.getReader(); for (;;) { const { done, value } = await rd.read(); if (done) break; c.push(Buffer.from(value)); } return Buffer.concat(c); }
async function blobGet(k) { for (const a of accs()) { try { const r = await BL.get(k, { access: a }); ACC = a; if (!r || r.statusCode !== 200) return null; return { b: await toBuf(r.stream), ct: r.blob.contentType }; } catch (e) { if (e && /not ?found/i.test(e.name + e.message)) return null; } } return null; }
async function blobPut(k, b, ct) { for (const a of accs()) { try { await BL.put(k, b, { access: a, addRandomSuffix: false, allowOverwrite: true, contentType: ct, cacheControlMaxAge: 31536000 }); ACC = a; return true; } catch (e) {} } return false; }
const recGet = async k => { const v = await db.cmd("HGET", "logos", k); try { return v ? JSON.parse(v) : null; } catch (e) { return null; } };
const recSet = (k, r) => db.cmd("HSET", "logos", k, JSON.stringify(r));
// Brandfetch picture for the domain: { b, ct } ; null = 404 (none) ; "err" = couldn't tell.
const bfGet = async (dom, type) => {
  try { const r = await fetch(`https://cdn.brandfetch.io/domain/${encodeURIComponent(dom)}/w/192/h/192/fallback/404/${type}?c=${process.env.BRANDFETCH_CLIENT_ID || "1idV1osLGLw2CjgZvWv"}`, { headers: { Accept: "image/png,image/webp,image/jpeg;q=0.9", "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148", Referer: "https://" + (process.env.VERCEL_PROJECT_PRODUCTION_URL || "eat-out-gamma.vercel.app") + "/" }, signal: AbortSignal.timeout(6000) });
    if (r.status === 404) return null; if (!r.ok) return "err " + r.status;
    const ct = (r.headers.get("content-type") || "").split(";")[0], b = Buffer.from(await r.arrayBuffer()); return /^image\//.test(ct) && b.length > 300 ? { b, ct } : null; } catch (e) { return "err " + String(e.name || e).slice(0, 30); }
};
// AI check before a logo is saved for a year: is this picture the restaurant's recognizable logo (not an ad, placeholder,
// food photo, other business, or an abstract mark most people wouldn't know on its own, like KFC's three stripes)?
// true / false ; null = couldn't check (no key, error, or a format the check can't read).
const OWN = /^(site-logo|site-icon|favicon)$/;
const LOGO_RULE = 10; // records made under an older rule are looked up again
const canCheck = () => !!process.env.ANTHROPIC_API_KEY;
// One-time retry of every "no logo found" answer saved before the search fixes (Dec 1, 2026 evening). After that a "none" is kept for the usual year.
const noneOld = r => r.src === "none" && !(Date.parse(r.c) >= Date.parse("2026-12-02T04:00:00Z"));
const stale = r => canCheck() && r.ai !== LOGO_RULE && !(r.ai >= 4 && r.src !== "none" && r.src !== "live"); // checked logos are kept; missing or unstored ones are looked up again
const CHEAP = process.env.CHEAP_MODEL || "claude-haiku-5-5", SMART = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5"; // logo check runs on Haiku; falls back to Sonnet if Haiku errors
async function looksRight(n, site, img, own) {
  if (!canCheck() || !img || !img.b) return { v: null, why: "no key" };
  const ct = String(img.ct || "").split(";")[0];
  if (!/^image\/(png|jpeg|gif|webp)$/.test(ct) || img.b.length > 4e6) return { v: null, why: "format " + ct };
  const c = new AbortController(), tm = setTimeout(() => c.abort(), 15000);
  try {
    const call = mdl => fetch("https://api.anthropic.com/v1/messages", { method: "POST", signal: c.signal, headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: mdl, max_tokens: 150, messages: [{ role: "user", content: [
        { type: "image", source: { type: "base64", media_type: ct, data: img.b.toString("base64") } },
        { type: "text", text: `This picture was found as the logo for the restaurant "${String(n).slice(0, 80)}"${site ? " (website " + site + ")" : ""}. It will be shown as a small square app icon next to the restaurant's name.
${own ? `It came from the restaurant's own website, so a simple emblem, silhouette or mark the restaurant uses as its icon counts as its logo.
Answer false ONLY if it is a food, dish or store photo, an ad or promotion, a placeholder or question mark, blank or unreadable, another company's logo (delivery app, payment, social network, website builder), or a website builder's default icon.` : `Is it this restaurant's own logo that a typical customer would recognize as that restaurant (its logo, wordmark, or well-known emblem)?
Answer false if it is an ad or promotion, a food or store photo, a placeholder or question mark, a generic icon, a different business, blank or unreadable, or an abstract shape most customers would not recognize on its own.`}
Reply with ONLY compact JSON: {"logo":true,"reason":"short"}` }] }] }) });
    let mdl = CHEAP, r = await call(mdl); if (!r.ok && mdl !== SMART) { mdl = SMART; r = await call(mdl); }
    const j = await r.json().catch(() => null), t = j && (j.content || []).filter(x => x.type === "text").map(x => x.text).join("");
    const m = r.ok && t && t.match(/\{[\s\S]*\}/); if (!m) return { v: null, why: "api " + r.status + " " + String(j && j.error && j.error.message || t || "").slice(0, 80) };
    const o = JSON.parse(m[0]); return { v: o.logo === true ? true : o.logo === false ? false : null, why: String(o.reason || "").slice(0, 70) + " [" + (mdl === CHEAP ? "haiku" : "sonnet") + "]" };
  } catch (e) { return { v: null, why: "error " + String(e.message || e).slice(0, 60) }; } finally { clearTimeout(tm); }
}
// The app's own finder, in order of quality; each step has an id so a wrong one can be skipped next time.
async function ownFind(n, st, wd, ll, skip, accept) {
  const ok = id => !skip.includes(id), A = async (x, id) => x && (await accept(x, id)) ? { img: x, id } : null; let r;
  if (st && ok("site-logo")) { const pk = img => accept(img, "site-logo"); pk.log = m => accept.log && accept.log(m);
    const x = await cap(logoFromSite(st, n, null, pk), 50000); if (x) return { img: x, id: "site-logo" }; }
  let si = null;
  if (st && ok("site-icon")) { si = await cap(fromSite(st, 256), 10000); if (si && si.w >= 256 && (r = await A(si, "site-icon"))) return r; }
  if (ok("wikidata")) { const q = wd || await cap(wdByName(n), 5000); if (q && (r = await A(await cap(fromWikidata(q), 8000), "wikidata"))) return r; }
  if (ok("image-search")) {
    if (canCheck()) { const x = await cap(byImageSearchChecked(n, st, img => accept(img, "image-search")), 50000); if (x) return { img: x, id: "image-search" }; }
    else if ((r = await A(await cap(byImageSearch(n), 14000), "image-search"))) return r;
  }
  if (si && si.w < 256 && (r = await A(si, "site-icon"))) return r;
  if (st && ok("favicon") && (r = await A(await cap(getImg(`https://www.google.com/s2/favicons?domain=${st}&sz=256`, 1200), 6000), "favicon"))) return r;
  return null;
}
async function resolve(q, old) {
  const n = String(q.n || "").trim().slice(0, 60), k = keyOf(n), ll = String(q.ll || "").split(",").map(Number);
  const skip = (old && old.skip) || [];
  let d = String(q.d || "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) d = "";
  const wd = /^Q\d+$/.test(String(q.wd || "")) ? q.wd : "";
  const st = d || (old && old.d) || await cap(siteByName(n, ll[0], ll[1]), 6000) || (canCheck() && await cap(siteBySearch(n, ll), 40000)) || "";
  const rej = [], chk = [], ai = canCheck() ? LOGO_RULE : 0, T0 = Date.now();
  const rec = { n, d: st, c: new Date().toISOString(), skip, rp: old && old.rp || "", v: Date.now(), ai, rej, chk };
  // Each candidate must pass the AI check. Brandfetch pictures that can't be checked are not used (its icon can be a promo or a
  // placeholder); the app's own finds are used unchecked only when the check can't run. Out of time: take what's left unchecked.
  const accept = async (img, id) => {
    if (!ai || Date.now() - T0 > 95000) { chk.push(id + ":unchecked"); return !ai || OWN.test(id); }
    const c = await looksRight(n, st, img, OWN.test(id)); chk.push(id + ":" + (c.v === true ? "yes" : c.v === false ? "no" : "?") + " " + c.why);
    if (c.v === false) { rej.push(id); return false; } return c.v === true || !id.startsWith("bf-");
  };
  accept.log = m => chk.push(String(m).slice(0, 160));
  // Brandfetch only for known brands (listed in the app, or a Wikidata brand): for small places it just has the site's tiny icon.
  // Its square "icon" (the brand's social avatar) is usually the most recognizable, but can be a promo or a placeholder; the check catches those.
  if (st && !SOCIAL.test(st) && (q.b || wd || await cap(wdByName(n), 5000))) {
    const dom = st.split(".").slice(-2).join(".");
    for (const t of ai ? ["icon", "symbol"] : ["symbol", "icon"]) {
      if (skip.includes("bf-" + t)) continue;
      const g = await bfGet(dom, t); if (!g) continue;
      if (typeof g === "string") chk.push("bf-" + t + ":" + g);
      if (typeof g === "string" ? !ai : await accept(g, "bf-" + t)) return { ...rec, src: "bf-" + t, d: dom, why: "brandfetch" };
    }
  }
  const f = await ownFind(n, st, wd, ll, skip, accept);
  if (f && useBlob()) {
    const ext = /svg/.test(f.img.ct) ? "svg" : /png/.test(f.img.ct) ? "png" : /webp/.test(f.img.ct) ? "webp" : "jpg";
    const bk = `logo/${k}-${rec.v}.${ext}`;
    if (await blobPut(bk, f.img.b, f.img.ct)) return { ...rec, src: "own", bk, ct: f.img.ct, why: f.id };
  }
  // No Blob store (or it failed): keep the approved picture in the database instead (logos are small).
  if (f && f.img.b.length <= 500000) {
    try { await db.cmd("SET", "logoimg:" + k, f.img.b.toString("base64")); return { ...rec, src: "own", bk: "redis:" + k, ct: f.img.ct, why: f.id }; } catch (e) { chk.push("save:" + String(e.message || e).slice(0, 60)); }
  }
  if (f) return { ...rec, src: "live", why: f.id }; // no Blob store: the phone uses the live finder (edge-cached 30 days)
  return { ...rec, src: "none", why: "nothing found" };
}
const srcId = r => r.src === "own" || r.src === "live" ? r.why : r.src; // what to skip when this logo is reported wrong
const pubRec = (r, x) => r && Object.assign({ n: r.n, src: r.src, d: r.src.startsWith("bf-") ? r.d : "", v: r.v, c: r.c, rp: r.rp || "" }, x ? { why: r.why, chk: r.chk || [] } : {});
module.exports = async (req, res) => {
  const q = req.query || {};
  const hasDb = db.configured();
  try {
    if (req.method === "POST") {
      const b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
      // "Choose logo": a picture someone picked on their phone (already cropped and shrunk there) becomes this restaurant's logo for everyone.
      if (b.set) {
        if (!hasDb) return res.status(501).json({ error: "The shared logo store isn't set up." });
        if (!(await require("./_auth").ok(req))) return res.status(401).json({ error: "Please sign in." });
        const n = String(b.n || "").trim().slice(0, 60), k = keyOf(n);
        if (k.length < 2) return res.status(400).json({ error: "Missing restaurant name." });
        const m = String(b.img || "").match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
        if (!m) return res.status(400).json({ error: "That picture couldn't be read." });
        const buf = Buffer.from(m[2], "base64");
        if (buf.length < 200 || buf.length > 450000) return res.status(400).json({ error: "That picture is too large." });
        const old = await recGet(k), v = Date.now();
        await db.cmd("SET", "logoimg:" + k, m[2]);
        const rec = { n, d: old && old.d || "", c: new Date().toISOString(), skip: old && old.skip || [], rp: old && old.rp || "", v, ai: LOGO_RULE, rej: [], chk: ["manual"], src: "own", bk: "redis:" + k, ct: m[1], why: "manual" };
        await recSet(k, rec);
        return res.status(200).json({ ok: true, rec: pubRec(rec) });
      }
      if (!b.report) return res.status(400).json({ error: "Unknown request." });
      if (!hasDb) return res.status(501).json({ error: "The shared logo store isn't set up." });
      if (!(await require("./_auth").ok(req))) return res.status(401).json({ error: "Please sign in." });
      const n = String(b.n || "").trim().slice(0, 60), k = keyOf(n);
      if (k.length < 2) return res.status(400).json({ error: "Missing restaurant name." });
      const old = await recGet(k);
      if (old && old.rp && Date.now() - Date.parse(old.rp) < WEEK) return res.status(429).json({ error: "This logo was checked recently. You can report it again after " + new Date(Date.parse(old.rp) + WEEK).toISOString().slice(0, 10) + ".", rec: pubRec(old) });
      const skip = [...new Set([...(old && old.skip || []), ...(old ? [srcId(old)] : /^bf-(symbol|icon)$/.test(String(b.cur || "")) ? [String(b.cur)] : [])])];
      const rec = await resolve({ ...b, n }, { ...(old || {}), skip, d: old && old.d });
      rec.rp = new Date().toISOString();
      await recSet(k, rec);
      return res.status(200).json({ ok: true, rec: pubRec(rec) });
    }
    if (q.list) {
      if (!hasDb) { res.setHeader("Cache-Control", "no-store"); return res.status(200).json({ logos: {} }); }
      const a = await db.cmd("HGETALL", "logos") || [], out = {};
      for (let i = 0; i + 1 < a.length; i += 2) { try { const r = JSON.parse(a[i + 1]); if (stale(r) || noneOld(r)) continue; out[a[i]] = pubRec(r); } catch (e) {} } // older-rule records are left out so phones ask again
      res.setHeader("Cache-Control", "public, s-maxage=120, stale-while-revalidate=86400");
      return res.status(200).json({ logos: out });
    }
    if (q.lk) { // not "k": the /api/logo rewrite already sets k=logo
      const k = keyOf(q.lk), r = hasDb && await recGet(k);
      if (!r || r.src !== "own" || !r.bk || (!useBlob() && !r.bk.startsWith("redis:"))) { res.setHeader("Cache-Control", "s-maxage=300"); return res.status(404).end(); }
      let hit = null;
      if (r.bk.startsWith("redis:")) { const v = await db.cmd("GET", "logoimg:" + k); if (v) hit = { b: Buffer.from(v, "base64"), ct: r.ct }; }
      else hit = await blobGet(r.bk);
      if (!hit || !hit.b.length) { res.setHeader("Cache-Control", "s-maxage=300"); return res.status(404).end(); }
      res.setHeader("Content-Type", hit.ct || r.ct || "image/png");
      res.setHeader("Cache-Control", "public, max-age=31536000, s-maxage=31536000, immutable");
      return res.status(200).send(hit.b);
    }
    if (q.r) {
      res.setHeader("Cache-Control", "no-store");
      if (!hasDb) return res.status(200).json({ rec: null });
      const n = String(q.n || "").trim().slice(0, 60), k = keyOf(n);
      if (k.length < 2) return res.status(400).json({ error: "Missing restaurant name." });
      const old = await recGet(k);
      if (old && Date.now() - Date.parse(old.c) < YEAR && !stale(old) && !noneOld(old) && !(q.d && !old.d && (old.src === "none" || old.src === "live"))) return res.status(200).json({ rec: pubRec(old, 1) });
      const rec = await resolve({ ...q, n }, old);
      await recSet(k, rec);
      return res.status(200).json({ rec: pubRec(rec, 1) });
    }
  } catch (e) { res.setHeader("Cache-Control", "no-store"); return res.status(502).json({ error: String(e.message || e).slice(0, 160) }); }
  return live(req, res);
};
