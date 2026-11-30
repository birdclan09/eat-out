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
async function belongs(name, url, at, req) {
  const h = hostOf(url);
  if (!h) return { ok: false, why: "none" };
  if (ownName(name, url)) return { ok: true, how: "name", site: h };
  const la = at && +at.la, lo = at && +at.lo;
  if (Number.isFinite(la) && Number.isFinite(lo) && !AGG.test(h)) {
    try { const w = await listedSite(name, la, lo, req), wh = hostOf(w); if (wh && !AGG.test(wh) && reg(wh) === reg(h)) return { ok: true, how: "listing", site: h }; } catch (e) { /* lookup failed: fall through */ }
  }
  return { ok: false, why: "other", site: h };
}
module.exports = { belongs, _t: { reg, hostOf, ownName } };
