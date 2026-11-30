// Source check for saved menus: a menu is shared with everyone only when the website its numbers were read from belongs to
// that restaurant. Two ways to pass, no human review:
//  1) name: the site's address carries the restaurant's name (isOwn: fivegugs.com for Five Guys, not a nutrition database);
//  2) listing: the site is the website listed for that restaurant at that location (map listing near the restaurant).
// Anything else (a third-party page, a typed-in item, an uploaded file or photo) stays private to the person who added it.
const { isOwn, AGG } = require("./_find");
const reg = h => String(h).toLowerCase().replace(/^www\./, "").split(".").slice(-2).join(".");
const hostOf = u => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ""); } catch (e) { return ""; } };
// Runs the place lookup in-process and returns the website listed for the nearest place with this name (within ~2 km).
async function listedSite(name, la, lo, req) {
  let out = null;
  const res = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; }, json(o) { out = o; return this; }, end() {} };
  await require("./place")({ method: "GET", headers: (req && req.headers) || {}, query: { name: String(name).slice(0, 60), lat: String(la), lon: String(lo), r: "2000" } }, res);
  const p = out && out.found && out.place;
  return p && p.mi <= 1.5 && /^https?:\/\//i.test(p.website || "") ? p.website : "";
}
// Stricter than isOwn for sharing: the site name may be the restaurant's name, a shortened form of it (rumbi.com for Rumbi
// Island Grill), or the name plus restaurant words only (cornerbakerycafe.com). Name plus anything else, like
// spitzsunflowerseeds.com for Spitz, does not pass on the name; it has to be the website listed for that location.
const squash = n => String(n).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/&/g, "and").replace(/^the\s+/, "").replace(/[^a-z0-9]/g, "");
const RW = "restaurants?|grille?|cafe|kitchen|eats|eatery|foods?|co|company|inc|llc|usa|us|online|menu|order|ordering|bar|bistro|diner|express|official|hq|brands?|bakery|pizza|pizzeria|tacos?|burgers?|bbq|sushi|deli|subs|chicken|coffee|cantina|and|the|utah|ut|slc";
const RWX = new RegExp("^(?:" + RW + "){1,3}$");
function ownName(name, url) {
  if (!isOwn(name, url)) return false;
  const n = squash(name), labels = hostOf(url).split(".").slice(0, -1).map(l => l.replace(/[^a-z0-9]/g, ""));
  return labels.some(l => l === n || (l.length >= 5 && n.startsWith(l)) || (n.length >= 5 && l.startsWith(n) && RWX.test(l.slice(n.length))));
}
// 3) content: when the address doesn't settle it (a calculator page, a website builder's file server, a nutrition database),
//    read the page and have Claude judge it against three questions. All three must come out right to share:
//    the page is about THIS restaurant; the items being saved are things it serves; it is not a grocery/packaged-product page
//    (Spitz the restaurant vs Spitz sunflower seeds). This is a strong filter, not proof, so these menus keep the
//    "third-party source" note in the app.
const MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
const CQ = (name, near, items) => `You are checking whether a source is a reliable nutrition source for one specific restaurant before its menu is shared with other people.
Restaurant: "${String(name).slice(0, 100)}"${near ? " (near " + near + ")" : ""}.
Items someone read from this source and wants to save for that restaurant:
${items.slice(0, 60).map(n => "- " + String(n).slice(0, 80)).join("\n")}
Answer three questions about the SOURCE above:
1. about: Is it about this restaurant (the restaurant itself or its menu), not a different business or a product that only shares the name?
2. fits: Are the listed items dishes or drinks this restaurant serves, and do they match what the source lists for it?
3. packaged: Is it mainly about grocery, retail or packaged products sold in stores (bagged snacks, seeds, bottled sauces, supplements) rather than a restaurant menu?
Reply with ONLY compact JSON on one line: {"about":true,"fits":true,"packaged":false,"reason":"one short plain sentence"}`;
async function contentCheck(name, url, items, at) {
  if (!process.env.ANTHROPIC_API_KEY) return { ok: false, why: "nocheck" };
  const { loadUrl } = require("./_src");
  let d; try { d = await loadUrl(url); } catch (e) { return { ok: false, why: "unreadable", reason: "The page couldn't be opened to check it." }; }
  const blk = d.kind === "pdf" ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: d.data } } : d.kind === "image" ? { type: "image", source: { type: "base64", media_type: d.mime, data: d.data } } : { type: "text", text: "SOURCE (" + url.slice(0, 200) + "):\n" + String(d.text || "").slice(0, 60000) };
  const near = at && Number.isFinite(+at.la) ? (+at.la).toFixed(2) + ", " + (+at.lo).toFixed(2) : "";
  const c = new AbortController(), tm = setTimeout(() => c.abort(), 60000);
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", signal: c.signal, headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model: MODEL, max_tokens: 300, messages: [{ role: "user", content: [blk, { type: "text", text: CQ(name, near, items) }] }] }) });
    const j = await r.json().catch(() => null), t = j && (j.content || []).filter(x => x.type === "text").map(x => x.text).join("");
    const m = t && t.match(/\{[\s\S]*\}/); if (!r.ok || !m) return { ok: false, why: "nocheck" };
    const o = JSON.parse(m[0]), ok = o.about === true && o.fits === true && o.packaged === false;
    return { ok, why: ok ? "" : "nomatch", reason: String(o.reason || "").slice(0, 200), about: !!o.about, fits: !!o.fits, packaged: !!o.packaged };
  } catch (e) { return { ok: false, why: "nocheck" }; } finally { clearTimeout(tm); }
}
async function belongs(name, url, at, req, items) {
  const h = hostOf(url);
  if (!h) return { ok: false, why: "none" };
  if (ownName(name, url)) return { ok: true, how: "name", site: h };
  const la = at && +at.la, lo = at && +at.lo;
  if (Number.isFinite(la) && Number.isFinite(lo) && !AGG.test(h)) {
    try { const w = await listedSite(name, la, lo, req), wh = hostOf(w); if (wh && !AGG.test(wh) && reg(wh) === reg(h)) return { ok: true, how: "listing", site: h }; } catch (e) { /* lookup failed: fall through */ }
  }
  // Not the restaurant's own site: judge the page itself (only when we know what's being saved from it).
  if (Array.isArray(items) && items.length) {
    const c = await contentCheck(name, url, items, at);
    if (c.ok) return { ok: true, how: "content", site: h, reason: c.reason };
    return { ok: false, why: c.why === "nomatch" ? "nomatch" : "other", site: h, reason: c.reason || "" };
  }
  return { ok: false, why: "other", site: h };
}
module.exports = { belongs, _t: { reg, hostOf, ownName, contentCheck } };
