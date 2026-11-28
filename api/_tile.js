// Map tiles via Geoapify (key stays in env var GEOAPIFY_KEY). Cached at Vercel's edge for 30 days.
const STYLES = new Set(["dark-matter-dark-grey", "dark-matter", "positron", "osm-bright-grey"]);
module.exports = async (req, res) => {
  const key = process.env.GEOAPIFY_KEY;
  if (!key) return res.status(501).end();
  const q = req.query || {};
  const z = +q.z, x = +q.x, y = +q.y, s = STYLES.has(q.s) ? q.s : "dark-matter-dark-grey", r = q.r === "2" ? "@2x" : "";
  if (![z, x, y].every(Number.isInteger) || z < 0 || z > 20 || x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) return res.status(400).end();
  try {
    const t = await fetch(`https://maps.geoapify.com/v1/tile/${s}/${z}/${x}/${y}${r}.png?apiKey=${key}`);
    if (!t.ok) return res.status(t.status).end();
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "public, max-age=604800, s-maxage=2592000");
    res.end(Buffer.from(await t.arrayBuffer()));
  } catch (e) { res.status(502).end(); }
};
