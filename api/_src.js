// Shared by import.js and verify.js: fetch a link (page, PDF or image) safely.
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36", HDR = { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" };
const bad = h => /^(localhost|0\.0\.0\.0|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1)/i.test(h) || !h.includes(".");
const strip = html => html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ").replace(/<\/(tr|p|div|li|h\d)>/gi, "\n").replace(/<\/(td|th)>/gi, " | ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();

async function get(u, ms) {
  const c = new AbortController(), tm = setTimeout(() => c.abort(), ms || 10000);
  try { const r = await fetch(u, { signal: c.signal, redirect: "follow", headers: HDR }); return r.ok ? (await r.text()).slice(0, 8e6) : ""; } catch (e) { return ""; } finally { clearTimeout(tm); }
}
const NUT = /calori|protein|"kcal"|\bcal\b/i;
// Pull the parts of a JavaScript app's bundle (and any same-site JSON it fetches) that mention nutrition.
async function appData(html, base) {
  const srcs = [];
  html.replace(/<script[^>]+src=["']([^"']+)["']/gi, (m, s) => { try { const a = new URL(s, base); if (a.origin === base.origin) srcs.push(a.href); } catch (e) {} return m; });
  html.replace(/<link[^>]+href=["']([^"']+\.js)["']/gi, (m, s) => { try { const a = new URL(s, base); if (a.origin === base.origin) srcs.push(a.href); } catch (e) {} return m; });
  const out = [], seen = new Set(), apis = new Set();
  const take = code => {
    code.replace(/["'`](\/(?:api|data)\/[\w\/.-]{1,80}|\/[\w\/.-]{1,80}\.json)["'`]/g, (m, p) => { apis.add(p); return m; });
    // Score 3,000-character slices: menu data looks like quoted dish names next to lots of small numbers; library code doesn't.
    const W = 3000, sc = [];
    for (let i = 0; i < code.length; i += W) {
      const t = code.slice(i, i + W);
      const names = (t.match(/["'`][A-Z][a-z]+(?:[ -][A-Za-z&']+){0,6}["'`]/g) || []).length;
      const nums = (t.match(/[:,\[]\s*\d{1,4}(?:\.\d+)?(?=\s*[,}\]])/g) || []).length;
      const nut = (t.match(/calori|protein|carb|sodium|\bfat\b/gi) || []).length;
      sc.push({ i, v: names * 3 + nums + nut * 5, ok: nums >= 15 && names >= 3 || nut >= 3 });
    }
    const pick = sc.filter(x => x.ok).sort((a, b) => b.v - a.v).slice(0, 45).sort((a, b) => a.i - b.i);
    for (const x of pick) if (out.join("").length < 140000) out.push(code.slice(x.i, x.i + W));
  };
  for (const s of [...new Set(srcs)].slice(0, 6)) {
    if (seen.has(s)) continue; seen.add(s);
    const code = await get(s, 12000); take(code);
    // Vite/webpack split chunks: follow imported same-site chunks once.
    code.replace(/["'`]((?:\.{0,2}\/)?(?:assets|static\/js|_next\/static\/chunks)\/[\w.\-\/]+\.js)["'`]/g, (m, p) => { try { const a = new URL(p, s).href; if (!seen.has(a) && srcs.length < 14) srcs.push(a); } catch (e) {} return m; });
  }
  for (const p of [...apis].slice(0, 6)) { const t = await get(new URL(p, base).href, 10000); if (NUT.test(t)) out.push(t.slice(0, 60000)); }
  return out.join("\n...\n").slice(0, 150000);
}

// Many sites keep the nutrition numbers in a script ON the page (an array or JSON) and draw the table from it with JavaScript,
// so the stripped page text shows only an empty table. Pull those scripts out: inline <script> blocks and JSON data blocks
// (application/json, __NEXT_DATA__, ld+json) that mention nutrition and contain lots of numbers.
function inlineData(html) {
  const out = [];
  html.replace(/<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/gi, (m, attr, code) => {
    if (code.length < 200 || !/calori|protein|kcal/i.test(code)) return m;
    const nums = (code.match(/[:,\[]\s*"?<?\d{1,4}(?:\.\d+)?"?(?=\s*[,}\]])/g) || []).length;
    if (nums < 20) return m;
    code = code.replace(/data:[\w\/+.-]+;base64,[A-Za-z0-9+\/=]+/g, "data:…").replace(/[A-Za-z0-9+\/=]{300,}/g, "…");
    out.push(code.length > 120000 ? code.slice(0, 120000) : code);
    return m;
  });
  return out.join("\n...\n").slice(0, 150000);
}
// Rough count of table-like lines that carry nutrition numbers (3+ numbers on a line).
const dataRows = t => t.split("\n").filter(l => (l.match(/(^|[\s|])<?\d+(\.\d+)?(?=[\s|]|$)/g) || []).length >= 3).length;

// Pages that post nutrition as pictures (label screenshots): list the page's content images in order, each with the
// nearest text before it (often the item's tab or heading), so the import can read the labels as images.
const SKIPIMG = /logo|icon|favicon|sprite|pixel|badge|spinner|loader|social|facebook|instagram|twitter|tiktok|youtube|pinterest|yelp|appstore|google-?play|arrow|placeholder|blank\./i;
function pageImages(html, base) {
  const out = [], seen = new Set();
  html.replace(/<img\b[^>]*>/gi, (tag, at) => {
    const g = n => { const m = tag.match(new RegExp("\\s" + n + "\\s*=\\s*[\"']([^\"']+)[\"']", "i")); return m ? m[1].replace(/&amp;/g, "&") : ""; };
    let src = g("data-src") || g("data-lazy-src") || g("src");
    const ss = g("srcset") || g("data-srcset");
    if (ss) { const best = ss.split(",").map(x => x.trim().split(/\s+/)).map(([u, w]) => ({ u, w: parseFloat(w) || 0 })).sort((a, b) => b.w - a.w)[0]; if (best && best.u) src = best.u; }
    if (!src || /^data:/i.test(src)) return tag;
    let u; try { u = new URL(src, base); } catch (e) { return tag; }
    if (!/^https?:$/.test(u.protocol) || bad(u.hostname) || /\.(svg|ico)($|\?)/i.test(u.pathname) || /doubleclick|audiohook|facebook\.com\/tr|google-analytics|googletagmanager|bat\.bing/i.test(u.href)) return tag;
    const file = decodeURIComponent(u.pathname.split("/").pop().replace(/\+/g, " ")).replace(/-\d{2,4}w(?=\.\w+$)/, "");
    if (SKIPIMG.test(file) || SKIPIMG.test(g("class")) || seen.has(u.href)) return tag;
    const w = parseInt(g("width")), h = parseInt(g("height"));
    if ((w && w < 120) || (h && h < 120)) return tag;
    seen.add(u.href);
    const before = strip(html.slice(Math.max(0, at - 3000), at)).split("\n").map(x => x.trim()).filter(x => x && x.length <= 60);
    out.push({ url: u.href, file, alt: g("alt").slice(0, 80), near: before.slice(-2).join(" / ").slice(0, 120) });
    return tag;
  });
  return out.slice(0, 80);
}

async function loadUrl(u) {
  let url; try { url = new URL(u); } catch (e) { throw new Error("That doesn't look like a web link."); }
  if (!/^https?:$/.test(url.protocol) || bad(url.hostname)) throw new Error("That link can't be used.");
  const c = new AbortController(), tm = setTimeout(() => c.abort(), 15000);
  try {
    const r = await fetch(url, { signal: c.signal, redirect: "follow", headers: { ...HDR, Accept: "text/html,application/xhtml+xml,application/pdf,image/*;q=0.9,*/*;q=0.8" } });
    if (!r.ok) throw new Error("The site returned " + r.status + ". Try uploading a PDF or screenshot instead.");
    const type = (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 20e6) throw new Error("That file is too large.");
    if (type === "application/pdf" || /\.pdf($|\?)/i.test(url.pathname)) return { kind: "pdf", data: buf.toString("base64") };
    if (/^image\/(png|jpe?g|gif|webp)$/.test(type)) return { kind: "image", mime: type.replace("jpg", "jpeg"), data: buf.toString("base64") };
    const html = buf.toString("utf8");
    const links = [];
    html.replace(/<a\s[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi, (m, h, t) => {
      try { const a = new URL(h, url); if (/^https?:$/.test(a.protocol) && /nutrition|calorie|allergen|menu|\.pdf($|\?)/i.test(a.pathname + " " + t.replace(/<[^>]+>/g, " "))) links.push(a.href); } catch (e) { /* skip */ }
      return m;
    });
    let text = strip(html).slice(0, 150000), images = null;
    if (dataRows(text) < 8) {
      // Few or no numbers in the visible text: look for the data in the page's own scripts first, then its script files.
      let js = inlineData(html);
      if (js.length < 200) js = await appData(html, url).catch(() => "");
      if (js.length >= 200) text = (text.length >= 200 ? text.slice(0, 20000) + "\n\n" : "") + "Nutrition data found inside this page's scripts (the site draws its table from this; field names may be abbreviated, and a comment in the code may say which column is which):\n" + js;
      // No numbers as text or in scripts: the numbers may be pictures (nutrition-label screenshots). Hand back the page's images.
      else if (!/\b(calories|kcal)\b[^\n]{0,20}\d|\d+\s*(cal|kcal)\b/i.test(text)) { const im = pageImages(html, url); if (im.length) images = im; }
    }
    if (text.length < 200) {
      // JavaScript app (React/Vite/Replit etc.): the menu lives in its script files or a JSON endpoint they call. Read those.
      const js = await appData(html, url).catch(() => "");
      if (js.length < 200) throw new Error("That page has almost no readable text (it loads its menu with JavaScript and the numbers weren't in its code). Upload the PDF or a screenshot instead.");
      text = "Nutrition data found inside this web app's code (field names may be abbreviated):\n" + js;
    }
    return { kind: "text", text, links: [...new Set(links)].slice(0, 12), ...(images ? { images } : {}) };
  } finally { clearTimeout(tm); }
}

function blocks(kind, d) {
  return kind === "pdf" ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: d.data } }
    : kind === "image" ? { type: "image", source: { type: "base64", media_type: d.mime, data: d.data } } : { type: "text", text: "SOURCE TEXT:\n" + d.text };
}
module.exports = { loadUrl, blocks, HDR, bad, _t: { inlineData, dataRows, strip, pageImages } };
