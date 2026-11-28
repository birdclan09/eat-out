// Menu item photos from the restaurant's own website. Stored in data/photos.json in the GitHub repo.
// GET           -> { photos: { <restaurant id>: { name, site, t, n, p: { <item id>: imageUrl } } } }
// POST {name, web?, items:[item names], force?} (needs x-edit-key if EDIT_KEY is set)
//   -> reads the restaurant's site (home page, then menu pages), collects pictures with their names,
//      matches them to the menu items, saves and returns { rec, pages, cand }.
const { readMenus, writeMenus } = require("./_gh");
const FILE = "data/photos.json";
const norm = s => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
const bad = h => /^(localhost|0\.0\.0\.0|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1)/i.test(h) || !h.includes(".");
const SIZE = /^(small|medium|large|regular|kids?|mini|half|full|whole|\d+|pc|pcs|piece|pieces|oz|in|inch|cup|bowl|plate|order|side|combo|meal|the|and|with|w|a|of|or|on|in|to)$/;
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

async function aiMatch(names, cands) {
  if (!process.env.ANTHROPIC_API_KEY || !names.length || !cands.length) return {};
  const list = cands.slice(0, 400).map((c, i) => i + "|" + c.label).join("\n");
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5", max_tokens: 4000, messages: [{ role: "user", content:
      `Match restaurant menu items to photo captions taken from the same restaurant's website. Only match when the caption clearly shows the same dish or drink (a size difference is fine; a different flavor or protein is not). Leave an item out if unsure.\nReturn ONLY JSON on one line: {"m":[[itemIndex,captionIndex]]}\n\nITEMS:\n${names.map((n, i) => i + "|" + n).join("\n")}\n\nCAPTIONS:\n${list}` }] }),
  });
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

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!process.env.GITHUB_TOKEN && !(req.query || {}).site) return req.method === "GET" ? res.status(200).json({ photos: {} }) : res.status(501).json({ error: "GITHUB_TOKEN is not set on the server." });
  try {
    if (req.method === "GET" && (req.query || {}).site) {
      const site = String(req.query.site).toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
      if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(site)) return res.status(400).json({ error: "Bad site." });
      if (req.query.debug) {
        const out = [];
        for (const u of ["https://www." + site + "/menu", "https://www." + site]) {
          const c = new AbortController(); setTimeout(() => c.abort(), 9000);
          try { const r = await fetch(u, { signal: c.signal, redirect: "follow", headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1", Accept: "text/html,*/*" } });
            const h = await r.text(); const i = h.search(/<img/i);
            out.push({ u, status: r.status, type: r.headers.get("content-type"), len: h.length, imgs: (h.match(/<img/gi) || []).length, first: i >= 0 ? h.slice(i, i + 400) : h.slice(0, 300), ext: extract({ url: r.url || u, html: h }).length });
          } catch (e) { out.push({ u, err: String(e.message) }); }
        }
        return res.status(200).json(out);
      }
      const { cands, pages } = await crawl(["https://www." + site, "https://" + site], Date.now());
      res.setHeader("Cache-Control", cands.length ? "public, s-maxage=2592000, stale-while-revalidate=604800" : "public, s-maxage=86400");
      return res.status(200).json({ site, pages: pages.length, cands: cands.slice(0, 800).map(c => [c.label, c.url]) });
    }
    if (req.method === "GET") { const { menus } = await readMenus(FILE); return res.status(200).json({ photos: menus }); }
    if (req.method !== "POST") return res.status(405).json({ error: "Use GET or POST." });
    if (!require("./_auth").ok(req)) return res.status(401).json({ error: "Wrong or missing edit key." });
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
      let best = null, bs = 0; for (const c of cands) { const s = score(it, c.label); if (s > bs) { bs = s; best = c; } }
      if (best && bs >= 0.62) p[norm(it)] = best.url; else left.push(it);
    }
    if (left.length && cands.length && Date.now() - t0 < 50000) {
      const ai = await aiMatch(left.slice(0, 150), cands).catch(() => ({}));
      for (const k in ai) p[norm(k)] = ai[k];
    }
    const rec = { name, site: host, t: new Date().toISOString(), n: Object.keys(p).length, p };
    for (let attempt = 0; attempt < 2; attempt++) {
      const { menus: all, sha } = await readMenus(FILE);
      const cur = all[id];
      if (cur && cur.p && !b.force) rec.p = Object.assign({}, cur.p, rec.p), rec.n = Object.keys(rec.p).length;
      all[id] = rec;
      try { await writeMenus(all, sha, `Photos: ${name} (${rec.n})`, FILE); break; } catch (e) { if (e.status === 409 && attempt === 0) continue; throw e; }
    }
    return res.status(200).json({ rec, pages: pages.length, cand: cands.length });
  } catch (e) {
    return res.status(502).json({ error: String(e.message || e).slice(0, 200) });
  }
};
module.exports.extract = extract; module.exports.score = score;
