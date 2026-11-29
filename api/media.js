// One function for map tiles, restaurant logos and menu item photos (Vercel Hobby allows 12 functions).
// /api/tile, /api/logo and /api/photos are rewritten here with ?k=tile|logo|photos (see vercel.json).
const H = { tile: require("./_tile"), logo: require("./_logo"), photos: require("./_photos"), img: require("./_img") };
module.exports = (req, res) => {
  const q = req.query || {};
  const k = q.k || (String(req.url || "").match(/\/api\/(tile|logo|photos|img)\b/) || [])[1];
  const h = H[k];
  return h ? h(req, res) : res.status(404).end();
};
