// Menu item photos from the restaurant's own website. Stored in data/photos.json in the GitHub repo. 
// GET           -> { photos: { <restaurant id>: { name, site, t, n, p: { <item id>: imageUrl } } } }
// POST {name, web?, items:[item names], force?} (needs x-edit-key if EDIT_KEY is set)
//   -> reads the restaurant's site (home page, then menu pages), collects pictures with their names,
//      matches them to the menu items, saves and returns { rec, pages, cand }.
const { readPhotos, writePhotos, readMenus } = require("./_gh");
const db = require("./_db");
const MISS_MS = 182 * 864e5; // "no photo found" is remembered for 6 months before that item is searched again
const FILE = "data/photos.json";
const norm = s => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
const bad = h => /^(localhost|0\.0\.0\.0|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1)/i.test(h) || !h.includes(".");
const SIZE = /^(small|medium|large|regular|kids?|mini|half|full|whole|\d+|pc|pcs|piece|pieces|oz|in|inch|cup|bowl|plate|order|side|combo|meal|the|and|with|w|a|of|or|on|in|to|fl|floz|hot|n)$/;
const toks = s => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/®|™|©/g, "").split(/[^a-z0-9]+/).filter(t => t && !SIZE.test(t)).map(t => t.replace(/(ies)$/, "y").replace(/([^s])s$/, "$1"));
const IMG = /\.(jpe?g|png|webp|avif)(\?|$)/i;
const unesc = s => s.replace(/\\u002[fF]/g, "/").replace(/\\\//g, "/").replace(/&amp;/g, "&");

async function get(u, ms = 9000) {
  const url = new URL(u);
  if (!/^https?:$/.test(url.protocol) || bad(url.hostname)) throw new Error("bad url");
  const c = new AbortController(), tm = setTimeout(() => c.abort(), ms);
  try {
    const r = await fetch(url, { signal: c.signal, redirect: "follow", headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1", Accept: "text/html,*/*" } });
    if (!r.ok || !/html|json/.test(r.headers.get("content-type") || "")) return null;
    return { url: r.url || u, html: (await r.text()).slice(0, 3e6) };
  } catch (e) { return null; } finally { clearTimeout(tm); }
}

// Pictures with a nearby name: <img alt>, structured data, embedded app JSON (name ... image), and an item page's og:image.
function extract(page) {
  const out = [], base = page.url, h = page.html;
  const abs = s => { try { const a = new URL(unesc(s.trim()), base); return /^https?:$/.test(a.protocol) ? a.href : null; } catch (e) { return null; } };
  const add = (label, src) => { label = String(label || "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#0?39;|&apos;/g, "'").replace(/\s+/g, " ").trim(); const u = src && abs(src); if (u && label.length >= 3 && label.length <= 90 && !/logo|icon|sprite|badge|banner|hero|favicon|\.svg/i.test(u)) out.push({ label, url: u }); };
  h.replace(/<img\b[^>]*>/gi, tag => {
    const at = k => { const m = tag.match(new RegExp("\\s" + k + "\\s*=\\s*[\"']([^\"']*)[\"']", "i")); return m ? m[1] : ""; };
    let src = at("src"); const set = at("srcset") || at("data-srcset");
    if (set) { const best = set.split(",").map(x => x.trim().split(/\s+/)).sort((a, b) => (parseInt(b[1]) || 0) - (parseInt(a[1]) || 0))[0]; if (best && best[0]) src = best[0]; }
    if (!src || /^data:/.test(src)) src = at("data-src") || at("data-lazy-src") || src;
    add(at("alt") || at("title"), src); return tag;
  });
  // JSON (Next.js data, JSON-LD, app state): a "name"/"title" value with an image URL within the same object nearby.
  const re = /"(?:name|title|displayName|productName|itemName)"\s*:\s*"((?:[^"\\]|\\.){3,90})"/g; let m;
  while ((m = re.exec(h)) && out.length < 4000) {
    const fwd = h.slice(m.index + m[0].length, m.index + 900), nx = fwd.search(/"(?:name|title|displayName|productName|itemName)"\s*:/);
    const back = h.slice(Math.max(0, m.index - 400), m.index), pv = Math.max(back.lastIndexOf('"name"'), back.lastIndexOf('"title"'));
    const pick = w => w.match(/"(?:image|imageUrl|image_url|imageURL|img|thumbnail|thumbnailUrl|photo|src|url|desktopImage|mobileImage|heroImage)"\s*:\s*(?:\{[^{}]*?"(?:url|src)"\s*:\s*)?"((?:https?:)?(?:\\?\/){1,2}[^"]+?\.(?:jpe?g|png|webp|avif)[^"]*)"/i);
    const im = pick(nx > 0 ? fwd.slice(0, nx) : fwd) || pick(back.slice(Math.max(back.lastIndexOf("{"), back.lastIndexOf("}") + 1, pv + 6)));
    if (im) add(JSON.parse('"' + m[1].replace(/"/g, '\\"') + '"'), im[1]);
  }
  const og = h.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) || h.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
  const tt = h.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) || h.match(/<title>([^<]+)<\/title>/i);
  if (og && tt && /\/(menu|food|product|item)s?\//i.test(new URL(base).pathname)) add(tt[1].split(/\s[|\-–:]\s/)[0], og[1]);
  return out;
}

function menuLinks(page, host) {
  const L = [];
  page.html.replace(/<a\s[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi, (x, href, txt) => {
    try { const a = new URL(href, page.url); const t = (a.pathname + " " + txt.replace(/<[^>]+>/g, " ")).toLowerCase();
      if (a.hostname.replace(/^www\./, "").endsWith(host) && /menu|food|our-food|products|eat|drinks|smoothie|burger|chicken|bowl|salad|sandwich|taco|burrito|breakfast|entree|category/.test(t) && !/nutrition|allergen|\.pdf|career|job|gift|franchis|privacy|terms|login|account|cart|location|store-locator/.test(t)) L.push(a.href.split("?")[0]);
    } catch (e) {}
    return x;
  });
  return [...new Set(L)];
}

function score(item, label) {
  const a = [...new Set(toks(item))], b = new Set(toks(label));
  if (!a.length || !b.size) return 0;
  const hit = a.filter(t => b.has(t)).length;
  if (!hit) return 0;
  // Every word of the caption is in the item name ("Cheeseburger" for "Cheeseburger, Protein Style"): good match, better the more it covers.
  return hit === b.size ? 0.6 + 0.4 * hit / a.length : hit / a.length - (b.size - hit) * 0.1;
}


// Website pictures: both sides must mostly agree. At least 60% of the item's words are in the picture's label AND at least 60%
// of the label's words are in the item, so a short label ("Cheese", "Steak") can't land on every item containing that word, and
// a full-sandwich picture ("Santa Fe Egg White") can't land on an add-on ("1 Egg White"). Size variants still share one picture.
function siteScore(item, label) {
  const a = [...new Set(toks(item))], b = new Set(toks(label));
  if (!a.length || !b.size) return 0;
  const hit = a.filter(t => b.has(t)).length, fa = hit / a.length, fb = hit / b.size;
  return fa >= 0.6 && fb >= 0.6 ? (fa + fb) / 2 : 0;
}

// Crawl: start pages, then menu links found on them, then one more level from menu pages. At most 14 pages / ~45 s.
async function crawl(starts, t0) {
  let host = ""; try { host = new URL(starts[0]).hostname.replace(/^www\./, "").split(".").slice(-2).join("."); } catch (e) {}
  const seen = new Set(), pages = [], queue = starts.map(u => ({ u, d: 0 }));
  for (const s of starts.slice()) { try { const o = new URL(s).origin; queue.push({ u: o + "/menu", d: 1 }, { u: o + "/our-menu", d: 1 }, { u: o + "/food", d: 1 }); } catch (e) {} }
  let cands = [];
  while (queue.length && pages.length < 14 && Date.now() - t0 < 45000) {
    const batch = queue.splice(0, 4).filter(q => !seen.has(q.u)); batch.forEach(q => seen.add(q.u));
    const got = await Promise.all(batch.map(q => get(q.u).then(p => p && { p, d: q.d })));
    for (const g of got.filter(Boolean)) {
      if (seen.has("done:" + g.p.url)) continue; seen.add("done:" + g.p.url); pages.push(g.p.url);
      cands = cands.concat(extract(g.p));
      if (g.d < 2) menuLinks(g.p, host).slice(0, 20).forEach(u => { if (!seen.has(u)) queue.push({ u, d: g.d + 1 }); });
    }
  }
  const byU = new Set(), byL = new Set();
  cands = cands.filter(c => { const k = norm(c.label); if (byU.has(c.url) || byL.has(k)) return false; byU.add(c.url); byL.add(k); return true; });
  return { cands, pages, host };
}

// Image search through Bright Data (BRIGHTDATA_KEY + BRIGHTDATA_ZONE, SERP API, Google Images; 5,000 free a month). Returns [{title, img, thumb, host}],
// null when no key is set, and THROWS when the search service itself fails (out of credits, bad key, outage, timeout), so a failure
// is never saved as "no photo for this item".

// Bright Data image results: `title` is only the source site's name, `source` is the picture's caption with that name glued on the end, and `link` is a Google redirect.
function mapBD(arr) {
  const http = v => typeof v === "string" && /^https?:\/\//.test(v) ? v : "";
  return arr.map(x => {
    const site = String(x.title || "").trim(); let cap = String(x.source || "").trim();
    if (site && cap.toLowerCase().endsWith(site.toLowerCase())) cap = cap.slice(0, cap.length - site.length).trim();
    const dom = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(site) ? site.toLowerCase().replace(/^www\./, "") : "";
    let host = dom || site.toLowerCase().replace(/\s+/g, ""); if (!host) { try { const h = new URL(x.link || "").hostname.replace(/^www\./, ""); if (!/(^|\.)google\./.test(h)) host = h; } catch (e) {} }
    return { title: cap || x.image_alt || site, site, img: http(x.original_image) || http(x.image_url) || http(x.original) || http(x.image), thumb: http(x.image) || http(x.thumbnail), host, w: x.original_width || x.image_width, h: x.original_height || x.image_height };
  }).filter(x => x.img);
}
// Image search through SerpApi (SERPAPI_KEY, Google Images; 250 free searches a month, 50 an hour). One search returns a full page
// of images, so the menu flow runs a few broad searches per restaurant and matches them against the whole menu.
function mapSerp(arr) {
  const http = v => typeof v === "string" && /^https?:\/\//.test(v) ? v : "";
  return arr.map(x => {
    let host = ""; try { host = new URL(x.link || "").hostname.replace(/^www\./, "").toLowerCase(); } catch (e) {}
    return { title: String(x.title || "").trim(), site: String(x.source || "").trim(), img: http(x.original), thumb: http(x.thumbnail), host, w: x.original_width, h: x.original_height };
  }).filter(x => x.img);
}
async function serpSearch(q, ms) {
  const key = process.env.SERPAPI_KEY; if (!key) return null;
  const u = "https://serpapi.com/search.json?" + new URLSearchParams({ engine: "google_images", q, gl: "us", hl: "en", api_key: key });
  let r, j = null;
  try { r = await fetch(u, { signal: AbortSignal.timeout(ms || 15000) }); j = await r.json().catch(() => null); }
  catch (e) { throw new Error(e.name === "TimeoutError" || e.name === "AbortError" ? "SerpApi timed out" : "SerpApi: " + String(e.message || e).slice(0, 100)); }
  if (!r.ok || !j || j.error) throw new Error("SerpApi " + r.status + ": " + String((j && j.error) || "no image list").slice(0, 120));
  const arr = j.images_results || [];
  serpSearch.raw = arr.slice(0, 3);
  return mapSerp(arr);
}
// Photo searches: SerpApi when its key is set (Bright Data was too slow for menus), otherwise Bright Data.
const photoSearch = (q, ms) => process.env.SERPAPI_KEY ? serpSearch(q, Math.min(ms || 15000, 20000)) : imgSearch(q, ms);
async function imgSearch(q, bdMs) {
  if (!process.env.BRIGHTDATA_KEY) return null;
  const c = new AbortController(), tm = setTimeout(() => c.abort(), bdMs || 30000);
  try {
    const u = "https://www.google.com/search?q=" + encodeURIComponent(q) + "&tbm=isch&gl=us&hl=en&brd_json=1";
    let r;
    for (let tryN = 0; tryN < 2; tryN++) {
      r = await fetch("https://api.brightdata.com/request", { method: "POST", signal: c.signal, headers: { Authorization: "Bearer " + process.env.BRIGHTDATA_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ zone: process.env.BRIGHTDATA_ZONE || "serp_api1", url: u, format: "raw" }) });
      if (r.status !== 502 && r.status !== 503) break; // Bright Data sometimes answers 502 under load: one more try
    }
    const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {}
    const arr = j && (j.images || j.image_results || j.images_results);
    if (!r.ok || !Array.isArray(arr)) throw new Error("Bright Data " + r.status + ": " + String((j && (j.message || j.error)) || t || "no image list").slice(0, 120));
    imgSearch.raw = arr.slice(0, 3);
    return mapBD(arr);
  } catch (e) { throw e.name === "AbortError" ? new Error("Bright Data timed out") : e; } finally { clearTimeout(tm); }
}
const FILL = /^(menu|nutrition|calorie|calories|review|reviews|recipe|copycat|price|prices|order|online|delivery|new|official|restaurant|com|www|near|me|photo|image|jpg|png)$/;
const STOCK = /(shutterstock|istockphoto|gettyimages|alamy|dreamstime|123rf|depositphotos|pinterest|facebook|instagram|tiktok|youtube|reddit|yelp|tripadvisor)/i;
const MERCH = /\b(t-?shirts?|shirts?|tees?|hoodies?|sweatshirts?|apparel|merch|merchandise|posters?|gift ?cards?|mugs?|plush)\b/i;
// Best picture for one item: words of the item in the title, the restaurant's own site, a real photo size; no stock-photo sites.
function pickImg(list, item, rest, site) {
  let best = null, bs = -1;
  for (const x of list || []) {
    if (!x.img || STOCK.test(x.host) || STOCK.test(x.site || "") || /\.svg|logo/i.test(x.img)) continue;
    if (MERCH.test(x.title || "") || MERCH.test(String(x.img).replace(/[_.\/+]/g, " ")) || /shop|merch|store\./i.test(x.host || "")) continue; // shirts, posters and the like are not food
    const rt = new Set(toks(rest)), tt = toks(x.title).filter(t => !rt.has(t) && !FILL.test(t));
    // The restaurant's name (or its website) has to show up in the result's title, source site or address: a blog's "pastrami sandwich" photo is not this restaurant's.
    if (rt.size && !(toks(x.title + " " + (x.site || "") + " " + String(x.host || "").replace(/\W/g, " ")).some(t => rt.has(t)) || (norm(rest).length > 3 && norm(x.host || "").includes(norm(rest))))) continue;
    let v = score(item, tt.join(" ")) + (site && x.host.endsWith(site) ? 0.5 : 0) + (toks(x.title + " " + (x.site || "") + " " + x.host.replace(/\W/g, " ")).some(t => rt.has(t)) ? 0.2 : 0);
    if (x.w && x.h && (x.w < 200 || x.h < 200 || x.w / x.h > 2.5 || x.h / x.w > 2.5)) v -= 0.5;
    if (x.w && x.h) { const m = Math.min(x.w, x.h); v += m < 400 ? -0.2 : Math.min(0.15, (m - 400) / 4000); } // prefer sharp, larger pictures
    if (v > bs) { bs = v; best = x; }
  }
  return best && bs >= 0.35 ? { u: best.img, t: best.thumb || "" } : null;
}

const CHEAP = process.env.CHEAP_MODEL || "claude-haiku-5-5", SMART = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5"; // photo matching runs on Haiku; falls back to Sonnet if Haiku errors
async function aiMatch(names, cands) {
  if (!process.env.ANTHROPIC_API_KEY || !names.length || !cands.length) return {};
  const list = cands.slice(0, 400).map((c, i) => i + "|" + c.label).join("\n");
  const call = mdl => fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: mdl, max_tokens: 4000, messages: [{ role: "user", content:
      `Match restaurant menu items to photo captions taken from the same restaurant's website. Only match when the caption clearly shows the same dish or drink (a size difference is fine; a different flavor or protein is not). Leave an item out if unsure.\nReturn ONLY JSON on one line: {"m":[[itemIndex,captionIndex]]}\n\nITEMS:\n${names.map((n, i) => i + "|" + n).join("\n")}\n\nCAPTIONS:\n${list}` }] }),
  });
  let r = await call(CHEAP); if (!r.ok && CHEAP !== SMART) r = await call(SMART);
  const j = await r.json().catch(() => null);
  const t = j && (j.content || []).filter(b => b.type === "text").map(b => b.text).join("");
  try { const o = JSON.parse(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1)); const res = {}; (o.m || []).forEach(([i, c]) => { if (names[i] && cands[c]) res[names[i]] = cands[c].url; }); return res; } catch (e) { return {}; }
}

// No website known: ask a web search for the restaurant's official menu page.
async function findSite(name, near) {
  if (!process.env.ANTHROPIC_API_KEY) return [];
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5", max_tokens: 800, tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 2 }],
      messages: [{ role: "user", content: `Find the official website of the restaurant "${name}"${near ? " near " + near : ""} and its menu page (the page that lists the food with pictures). Reply with ONLY URLs on the restaurant's own domain, one per line: menu page first, then the homepage.` }] }),
  });
  const j = await r.json().catch(() => null);
  const t = j ? (j.content || []).filter(b => b.type === "text").map(b => b.text).join("\n") : "";
  return (t.match(/https?:\/\/[^\s)"'<>\]]+/g) || []).map(u => u.replace(/[.,;]+$/, "")).filter(u => !/(yelp|facebook|instagram|tripadvisor|doordash|ubereats|grubhub|google|wikipedia|toasttab)/i.test(u)).slice(0, 3);
}

// Public: find photos for a restaurant's menu items by image search. Each item is searched once; results (and misses) are saved for every device.

// A few broad image searches per restaurant ("Arby's menu", "Arby's chicken", ...) return dozens of captioned pictures each; every menu item is matched against all of them at once.
// That is about 6 searches for a whole menu instead of one slow search per item.
function bulkQueries(items, name) {
  const rt = new Set(toks(name)), cnt = {};
  for (const it of items) for (const t of new Set(toks(it).filter(t => t.length > 2 && !FILL.test(t) && !rt.has(t)))) cnt[t] = (cnt[t] || 0) + 1;
  const top = Object.entries(cnt).filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([t]) => t);
  return [`${name} menu`, ...top.map(t => `${name} ${t}`)];
}
// Broad results are only trusted when the caption has (nearly) every distinctive word of the item, so "Chicken Bacon Swiss" never gets a "Chicken Tenders" picture.
function matchAll(cands, items, name, site) {
  const out = {}, rt = new Set(toks(name));
  for (const it of items) {
    const A = [...new Set(toks(it).filter(t => !rt.has(t) && !FILL.test(t)))]; if (!A.length) continue;
    const ok = cands.filter(c => { const B = new Set(toks(c.title)); return A.filter(t => !B.has(t)).length <= Math.floor(A.length / 4); });
    const pk = ok.length && pickImg(ok, it, name, site); if (pk) { out[norm(it)] = pk.u; out["~" + norm(it)] = pk.t; }
  }
  return out;
}
// Spoonacular menu-item test (debug only, saves nothing): how many of a chain's items Spoonacular has, with images, and what it cost.
async function spoonTest(name, pages) {
  const key = process.env.SPOONACULAR_KEY; if (!key) return { error: "SPOONACULAR_KEY is not set in Vercel." };
  const id = norm(name), out = { chain: name, pages: [], items: [] }, t0 = Date.now();
  for (let p = 0; p < pages; p++) {
    const u = "https://api.spoonacular.com/food/menuItems/search?" + new URLSearchParams({ query: name, number: "100", offset: String(p * 100), apiKey: key });
    const t1 = Date.now(); let r, j = null;
    try { r = await fetch(u, { signal: AbortSignal.timeout(15000) }); j = await r.json().catch(() => null); }
    catch (e) { out.pages.push({ page: p + 1, error: String(e.message || e).slice(0, 150) }); break; }
    const quota = { request: r.headers.get("x-api-quota-request"), used_today: r.headers.get("x-api-quota-used"), left_today: r.headers.get("x-api-quota-left") };
    if (!r.ok || !j) { out.pages.push({ page: p + 1, status: r.status, error: String((j && (j.message || j.status)) || "no JSON").slice(0, 200), quota }); break; }
    const list = j.menuItems || [];
    out.total_matches = j.totalMenuItems;
    out.pages.push({ page: p + 1, ms: Date.now() - t1, returned: list.length, quota });
    for (const m of list) out.items.push({ id: m.id, title: m.title, chain: m.restaurantChain, image: m.image });
    if (list.length < 100 || (p + 1) * 100 >= (j.totalMenuItems || 0)) break;
  }
  const mine = out.items.filter(m => { const c = norm(m.chain); return c && (c === id || c.includes(id) || id.includes(c)); });
  out.ms = Date.now() - t0;
  out.chains_seen = [...new Set(out.items.map(m => m.chain))].slice(0, 15);
  out.this_chain = { items: mine.length, with_image: mine.filter(m => m.image).length };
  // Check every picture: real item photos (img.spoonacular.com/menu-items/) vs generic stand-ins (spoonacular.com/menuItemImages/).
  // A real photo that fails is retried with the documented size suffix (-312x231, .jpg then .png). Checking pictures costs no points.
  const head = async u => { try { const r = await fetch(u, { method: "HEAD", signal: AbortSignal.timeout(6000) }); return r.ok && /^image\//.test(r.headers.get("content-type") || "") ? +(r.headers.get("content-length") || 0) || -1 : 0; } catch (e) { return 0; } };
  const withImg = mine.filter(m => m.image), res = [];
  for (let i = 0; i < withImg.length; i += 12) {
    res.push(...await Promise.all(withImg.slice(i, i + 12).map(async m => {
      const generic = /\/menuItemImages\//.test(m.image);
      let b = await head(m.image), used = m.image;
      if (!b && !generic) { const base = "https://img.spoonacular.com/menu-items/" + m.id; for (const v of [base + "-312x231.jpg", base + "-312x231.png"]) { b = await head(v); if (b) { used = v; break; } } }
      return { title: m.title, generic, ok: !!b, bytes: b > 0 ? b : null, url: used, fixed: used !== m.image };
    })));
  }
  const real = res.filter(x => !x.generic), kb = a => { const v = a.filter(x => x.bytes).map(x => x.bytes).sort((p, q) => p - q); return v.length ? Math.round(v[v.length >> 1] / 1024) + " KB" : "unknown"; };
  out.pictures = {
    checked: res.length,
    real_photos_loading: real.filter(x => x.ok && !x.fixed).length,
    real_photos_loading_only_with_size: real.filter(x => x.ok && x.fixed).length,
    real_photos_broken: real.filter(x => !x.ok).length,
    generic_stand_ins: res.filter(x => x.generic).length,
    generic_broken: res.filter(x => x.generic && !x.ok).length,
    typical_real_size: kb(real.filter(x => x.ok)),
    typical_generic_size: kb(res.filter(x => x.generic && x.ok)),
  };
  out.check_ms = Date.now() - t0 - (out.ms || 0);
  out.working_examples = real.filter(x => x.ok).slice(0, 6).map(x => x.title + "  |  " + x.url);
  out.broken_examples = real.filter(x => !x.ok).slice(0, 6).map(x => x.title + "  |  " + x.url);
  out.generic_examples = res.filter(x => x.generic).slice(0, 4).map(x => x.title + "  |  " + x.url);
  // Compare with the menu saved in the app, if there is one.
  try { const { menus } = await readMenus(), rec = menus[id]; if (rec && Array.isArray(rec.items)) { const have = new Set(mine.map(m => norm(m.title))); const names = rec.items.map(x => x.n); out.saved_menu = { items: names.length, exact_name_matches: names.filter(n => have.has(norm(n))).length }; } else out.saved_menu = "none saved for this name"; } catch (e) { out.saved_menu = "read failed"; }
  delete out.items;
  return out;
}
async function searchMode(b, res) {
  const T0 = Date.now();
  const name = String(b.name || "").trim().slice(0, 100), id = norm(name);
  const items = [...new Set((Array.isArray(b.items) ? b.items : []).map(x => String(x || "").trim().slice(0, 120)).filter(Boolean))].slice(0, 400);
  if (!id || !items.length) return res.status(400).json({ error: "Missing restaurant name or items." });
    const site = String(b.web || "").toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
  const { menus: all0 } = await readPhotos();
  const cur = all0[id] || { name, p: {}, miss: {} }, now = Date.now();
  const todo = items.filter(it => { const k = norm(it); return !(cur.p || {})[k] && !((cur.miss || {})[k] && now - Date.parse(cur.miss[k]) < MISS_MS); });
  if (!todo.length) return res.status(200).json({ rec: cur, searched: 0 });
  // One search per restaurant at a time: a second phone opening the same restaurant waits for the first one's results instead of searching again.
  const LK = "phlock:" + id; let locked = false;
  if (db.configured()) { try { locked = (await db.cmd("SET", LK, "1", "NX", "EX", 75)) === "OK"; if (!locked) return res.status(200).json({ rec: cur, searched: 0, busy: true }); } catch (e) {} }
  try { return await runSearch(); } finally { if (locked) db.cmd("DEL", LK).catch(() => {}); }
  async function runSearch() {
  const found = {}, miss = {}; let fails = 0, lastErr = "", crawled = "";
  // 1) The restaurant's own website first (free, official pictures). Read at most once every 30 days per restaurant.
  if (site && !(cur.cr && now - Date.parse(cur.cr) < 30 * 864e5)) {
    try {
      const { cands } = await crawl(["https://www." + site, "https://" + site], Date.now() - 20000); // ~25 s budget
      crawled = new Date().toISOString();
      for (const it of todo) { let best = null, bs = 0; for (const c of cands) { const v = siteScore(it, c.label); if (v > bs) { bs = v; best = c; } } if (best && bs >= 0.62) found[norm(it)] = best.url; }
    } catch (e) {}
  }
  let left = todo.filter(it => !found[norm(it)]);
  const serp = !!process.env.SERPAPI_KEY, hasKey = serp || !!process.env.BRIGHTDATA_KEY;
  if (!hasKey) left.length = 0;
  // 2) A handful of broad image searches, matched against the whole menu. Not finding an item this way is NOT recorded as a miss. Done at most once a month per restaurant.
  let bulk = "";
  if (left.length > 3 && !(cur.bk && now - Date.parse(cur.bk) < 30 * 864e5)) {
    const cands = [], seen = new Set(); let ok = 0;
    const qs = bulkQueries(left, name);
    for (let i = 0; i < qs.length; i += 6) { // 6 at a time (SerpApi: at most 6 searches per restaurant, once a month) (tested: 6 at once is about 3x faster than one by one; 12 at once times out)
      await Promise.all(qs.slice(i, i + 6).map(async q => {
        try { const l = await photoSearch(q, 40000); ok++; for (const x of l || []) if (x.img && !seen.has(x.img)) { seen.add(x.img); cands.push(x); } } catch (e) { fails++; lastErr = String(e.message || e); }
      }));
    }
    if (ok) { bulk = new Date().toISOString(); Object.assign(found, matchAll(cands, left, name, site)); left = left.filter(it => !found[norm(it)]); }
  }
  // 3) One search per leftover item, a few per open (these are the only ones recorded as misses).
  left = serp ? [] : left.slice(0, 12); // two rounds of 6 (none with SerpApi: its free plan is 250 searches a month, so only the broad searches run)
  for (let i = 0; i < left.length; i += 6) {
    // Stop early when the search service is failing (e.g. out of credits): nothing is marked as a miss, so these items are tried again later.
    if (fails >= 3 && !Object.keys(found).length) break;
    if (Date.now() - T0 > 40000) break; // the rest are searched on the next open
    await Promise.all(left.slice(i, i + 6).map(async it => {
      let list;
      try { list = await imgSearch(`${name} ${it}`, 45000); } catch (e) { fails++; lastErr = String(e.message || e); return; }
      const pk = pickImg(list, it, name, site);
      if (pk) { found[norm(it)] = pk.u; found["~" + norm(it)] = pk.t; } else miss[norm(it)] = new Date().toISOString();
    }));
  }
  if (!Object.keys(found).length && !Object.keys(miss).length && !crawled && !bulk) return res.status(200).json({ rec: cur, searched: 0, error: lastErr ? "Image search failed: " + lastErr : "No image search key is set." });
  let rec = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { menus: all, sha } = await readPhotos();
    const c = all[id] || { name, p: {}, miss: {} };
    const p = Object.assign({}, c.p || {}), th = Object.assign({}, c.th || {});
    const bad = c.bad || {}; for (const k in found) if (k[0] !== "~" && (bad[k] || []).includes(found[k])) { delete found[k]; delete found["~" + k]; }
    for (const k in found) if (k[0] === "~") { if (found[k]) th[k.slice(1)] = found[k]; } else p[k] = found[k];
    rec = { name: c.name || name, site: site || c.site || "", t: new Date().toISOString(), n: Object.keys(p).length, p, th, miss: Object.assign({}, c.miss || {}, miss), src: "search", cr: crawled || c.cr || "", bk: bulk || c.bk || "" , bad: c.bad };
    all[id] = rec;
    try { await writePhotos(all, sha, `Photos: ${name} (+${Object.keys(found).filter(k => k[0] !== "~").length})`); break; } catch (e) { if (e.status === 409 && attempt === 0) continue; throw e; }
  }
  return res.status(200).json({ rec, searched: todo.length, failed: fails, error: fails ? "Image search failed for " + fails + " item(s): " + lastErr : undefined });
  }
}

// "Report wrong photo": the shown picture is removed for everyone and never used again for that item; one new search looks for another.
async function reportMode(b, res) {
  const name = String(b.name || "").trim().slice(0, 100), id = norm(name), it = String(b.item || "").trim().slice(0, 120), k = norm(it), url = String(b.url || "");
  if (!id || !k || !url) return res.status(400).json({ error: "Missing restaurant, item or photo." });
  let found = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { menus: all, sha } = await readPhotos();
    const c = all[id]; if (!c || !c.p || c.p[k] !== url) return res.status(200).json({ rec: c || null, note: "That photo was already changed." });
    const bad = Object.assign({}, c.bad || {}); bad[k] = [...(bad[k] || []), url].slice(-6);
    const p = Object.assign({}, c.p), th = Object.assign({}, c.th || {}), miss = Object.assign({}, c.miss || {});
    delete p[k]; delete th[k]; delete miss[k];
    if (found === null) {
      found = false;
      if (process.env.SERPAPI_KEY || process.env.BRIGHTDATA_KEY) {
        try { const list = (await photoSearch(`${name} ${it}`, 20000)).filter(x => !bad[k].includes(x.img)); const pk = pickImg(list, it, name, c.site || ""); if (pk) found = pk; else miss[k] = new Date().toISOString(); } catch (e) { found = null; }
      }
    }
    if (found) { p[k] = found.u; if (found.t) th[k] = found.t; }
    const rec = Object.assign({}, c, { t: new Date().toISOString(), n: Object.keys(p).length, p, th, miss, bad });
    all[id] = rec;
    try { await writePhotos(all, sha, `Photos: ${name} wrong photo reported (${it})`); return res.status(200).json({ rec, replaced: !!found }); } catch (e) { if (e.status === 409 && attempt === 0) continue; throw e; }
  }
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!process.env.GITHUB_TOKEN && !(req.query || {}).site) return req.method === "GET" ? res.status(200).json({ photos: {} }) : res.status(501).json({ error: "GITHUB_TOKEN is not set on the server." });
  try {
    // Debug: /api/photos?debug=1&n=Arby's&it=Classic Roast Beef&site=arbys.com[&crawl=1][&to=45 = wait up to 45 s for Bright Data]. Runs ONE image search (1 credit) and shows what happened.
    if (req.method === "GET" && (req.query || {}).debug) {
      const q = req.query, n = String(q.n || "").slice(0, 100), it = String(q.it || "").slice(0, 120), site = String(q.site || "").toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
      // Parallel-speed test: ?debug=1&n=Kneaders&par=1,6,12 runs groups of that many different searches at the same time, one group after another (1 credit each).
      // Spoonacular test: ?debug=1&spoon=Arby's[&pages=3] searches Spoonacular's menu items for that chain (about 2 points per page of 100).
      if (q.spoon) return res.status(200).json(await spoonTest(String(q.spoon).slice(0, 100), Math.min(5, Math.max(1, +q.pages || 3))));
      if (q.bulk) {
        const nm = String(q.bulk).slice(0, 100); let items = [];
        let from = "saved menu";
        try { const { menus } = await readMenus(), rec = menus[norm(nm)]; items = (rec && rec.items || []).map(x => x.n); } catch (e) {}
        // No saved menu: use the restaurant's items from the app's own FatSecret search, like the app does when it shows that menu.
        if (!items.length) { from = "FatSecret"; try { const j = await require("./search").fatsecret(nm); if (j.fail) throw new Error(j.fail.error); items = [...new Set((j.items || []).filter(x => norm(x.brand) && (norm(x.brand).includes(norm(nm)) || norm(nm).includes(norm(x.brand)))).map(x => x.name))]; } catch (e) { from = "none (FatSecret failed: " + String(e.message || e).slice(0, 80) + ")"; } }
        const qs = bulkQueries(items, nm), t0 = Date.now(), cands = [], seen = new Set(), errs = [];
        const per = await Promise.all(qs.map(async qq => { const t1 = Date.now(); try { const l = await photoSearch(qq, 20000) || []; for (const x of l) if (!seen.has(x.img)) { seen.add(x.img); cands.push(x); } return { q: qq, ms: Date.now() - t1, images: l.length }; } catch (e) { errs.push(String(e.message || e)); return { q: qq, ms: Date.now() - t1, error: String(e.message || e).slice(0, 120) }; } }));
        const m = items.length ? matchAll(cands, items, nm, "") : {};
        return res.status(200).json({ service: process.env.SERPAPI_KEY ? "SerpApi" : "Bright Data", items_from: from, menu_items: items.length, total_ms: Date.now() - t0, searches: per, unique_images: cands.length, matched: Object.keys(m).filter(k => k[0] !== "~").length, sample: Object.entries(m).filter(([k]) => k[0] !== "~").slice(0, 8).map(([k, u]) => k + "  |  " + u), first_images: cands.slice(0, 6).map(x => (x.host || "?") + " | " + x.title.slice(0, 60)) });
      }
      if (q.par) {
        const W = ["pastrami", "turkey", "ham", "club", "salad", "cookie", "soup", "breakfast", "chicken", "bread", "wrap", "sandwich", "burger", "fries", "cinnamon", "bacon", "egg", "avocado", "roast", "beef"];
        const res2 = []; let wi = 0;
        for (const g of String(q.par).split(",").map(x => Math.min(20, Math.max(1, +x || 1))).slice(0, 4)) {
          const t0 = Date.now(), per = await Promise.all(Array.from({ length: g }, async () => { const w = W[wi++ % W.length], t1 = Date.now(); try { const l = await imgSearch(`${n} ${w}`, 40000); return { ms: Date.now() - t1, n: (l || []).length }; } catch (e) { return { ms: Date.now() - t1, err: String(e.message || e).slice(0, 60) }; } }));
          const ms = per.map(x => x.ms).sort((a, b) => a - b);
          res2.push({ at_once: g, total_ms: Date.now() - t0, fastest_ms: ms[0], median_ms: ms[ms.length >> 1], slowest_ms: ms[ms.length - 1], errors: per.filter(x => x.err).length, first_error: (per.find(x => x.err) || {}).err });
        }
        return res.status(200).json({ tests: res2 });
      }
      const out = { keys: { serpapi: !!process.env.SERPAPI_KEY, brightdata: !!process.env.BRIGHTDATA_KEY, zone: process.env.BRIGHTDATA_ZONE || "serp_api1" }, photo_search: process.env.SERPAPI_KEY ? "SerpApi" : "Bright Data" };
      try { const { menus } = await readPhotos(), c = menus[norm(n)]; out.record = c ? { photos: Object.keys(c.p || {}).length, misses: Object.keys(c.miss || {}).length, crawled: c.cr || "", site: c.site || "", saved: c.t } : "none saved"; } catch (e) { out.record = "read failed: " + String(e.message || e).slice(0, 100); }
      if (n && it) {
        const t0 = Date.now();
        try { const list = await photoSearch(`${n} ${it}`, Math.min(55000, Math.max(5000, (+q.to || 15) * 1000))); const RAW = process.env.SERPAPI_KEY ? serpSearch.raw : imgSearch.raw; out.rawKeys = Object.keys((RAW || [])[0] || {}); out.raw = (RAW || []).map(x => JSON.stringify(x).slice(0, 700)); out.mapped = (list || []).slice(0, 3).map(x => ({ title: x.title, host: x.host, img: String(x.img || "").slice(0, 100), w: x.w, h: x.h })); out.search = { ms: Date.now() - t0, results: list ? list.length : null, first: (list || []).slice(0, 5).map(x => (x.host || "?") + " | " + String(x.title || "").slice(0, 50)) }; const pk = list && pickImg(list, it, n, site); out.pick = pk ? { host: pk.h || "", url: String(pk.u || "").slice(0, 120) } : "no result passed the match check"; }
        catch (e) { out.search = { ms: Date.now() - t0, error: String(e.message || e).slice(0, 400) }; }
      }
      if (site && q.crawl) { const t1 = Date.now(); try { const { cands, pages } = await crawl(["https://www." + site, "https://" + site], Date.now() - 20000); out.crawl = { ms: Date.now() - t1, pages: pages.length, photos: cands.length, sample: cands.slice(0, 5).map(c => c.label) }; } catch (e) { out.crawl = { error: String(e.message || e).slice(0, 200) }; } }
      return res.status(200).json(out);
    }
    if (req.method === "GET" && (req.query || {}).site) {
      const site = String(req.query.site).toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
      if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(site)) return res.status(400).json({ error: "Bad site." });
      const { cands, pages } = await crawl(["https://www." + site, "https://" + site], Date.now());
      res.setHeader("Cache-Control", cands.length ? "public, s-maxage=2592000, stale-while-revalidate=604800" : "public, s-maxage=86400");
      return res.status(200).json({ site, pages: pages.length, cands: cands.slice(0, 800).map(c => [c.label, c.url]) });
    }
    if (req.method === "GET") { const { menus } = await readPhotos(); res.setHeader("Cache-Control", "public, s-maxage=60, stale-while-revalidate=86400"); return res.status(200).json({ photos: menus }); }
    if (req.method !== "POST") return res.status(405).json({ error: "Use GET or POST." });
    const b0 = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
    if (b0.mode === "search") return searchMode(b0, res);
    if (b0.mode === "report") return reportMode(b0, res);
    const _u = await require("./_auth").need(req, res); if (!_u) return;
    const b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
    const name = String(b.name || "").trim().slice(0, 100), id = norm(name);
    const items = [...new Set((Array.isArray(b.items) ? b.items : []).map(x => String(x || "").trim().slice(0, 120)).filter(Boolean))].slice(0, 400);
    if (!id || !items.length) return res.status(400).json({ error: "Missing restaurant name or items." });
    const t0 = Date.now();
    let starts = [];
    const web = String(b.web || "").trim();
    if (web) starts.push(/^https?:\/\//.test(web) ? web : "https://" + web);
    else starts = await findSite(name, String(b.near || "").slice(0, 60));
    if (!starts.length) return res.status(200).json({ rec: null, note: "Couldn't find the restaurant's website." });
    let { cands, pages, host } = await crawl(starts, t0);
    const p = {}, left = [];
    for (const it of items) {
      let best = null, bs = 0; for (const c of cands) { const s = siteScore(it, c.label); if (s > bs) { bs = s; best = c; } }
      if (best && bs >= 0.62) p[norm(it)] = best.url; else left.push(it);
    }
    if (left.length && cands.length && Date.now() - t0 < 50000) {
      const ai = await aiMatch(left.slice(0, 150), cands).catch(() => ({}));
      for (const k in ai) p[norm(k)] = ai[k];
    }
    const rec = { name, site: host, t: new Date().toISOString(), n: Object.keys(p).length, p };
    for (let attempt = 0; attempt < 2; attempt++) {
      const { menus: all, sha } = await readPhotos();
      const cur = all[id];
      if (cur && cur.p && !b.force) rec.p = Object.assign({}, cur.p, rec.p), rec.n = Object.keys(rec.p).length;
      all[id] = rec;
      try { await writePhotos(all, sha, `Photos: ${name} (${rec.n})`); break; } catch (e) { if (e.status === 409 && attempt === 0) continue; throw e; }
    }
    return res.status(200).json({ rec, pages: pages.length, cand: cands.length });
  } catch (e) {
    return res.status(502).json({ error: String(e.message || e).slice(0, 200) });
  }
};
module.exports.mapBD = mapBD; module.exports.bulkQueries = bulkQueries; module.exports.matchAll = matchAll; module.exports.imgSearch = imgSearch; module.exports.serpSearch = serpSearch; module.exports.mapSerp = mapSerp; module.exports.extract = extract; module.exports.score = score; module.exports.pickImg = pickImg;
