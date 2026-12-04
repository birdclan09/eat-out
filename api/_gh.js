// Tiny GitHub contents-API helper. Saved menus live in data/menus.json in the repo. Photo saves go to the data branch (build retry 2).
const REPO = process.env.GITHUB_REPO || "birdclan09/eat-out", BRANCH = process.env.GITHUB_BRANCH || "main", PATH = "data/menus.json";
const H = () => ({ Authorization: "Bearer " + process.env.GITHUB_TOKEN, Accept: "application/vnd.github+json", "User-Agent": "eat-out-app", "X-GitHub-Api-Version": "2022-11-28" });
const at = p => `https://api.github.com/repos/${REPO}/contents/${p}`;
async function readMenus(path = PATH, branch = BRANCH) {
  const r = await fetch(`${at(path)}?ref=${branch}`, { headers: H() });
  if (r.status === 404) return { menus: {}, sha: null };
  const j = await r.json().catch(() => null);
  if (!r.ok || !j) throw new Error("GitHub read failed (" + r.status + ")" + (j && j.message ? ": " + j.message : ""));
  let menus = {};
  try { menus = JSON.parse(Buffer.from(j.content || "", "base64").toString("utf8") || "{}"); } catch (e) {}
  return { menus, sha: j.sha };
}
async function writeMenus(menus, sha, message, path = PATH, branch = BRANCH) {
  const body = { message, branch, content: Buffer.from(JSON.stringify(menus, null, 1)).toString("base64") };
  if (sha) body.sha = sha;
  const r = await fetch(at(path), { method: "PUT", headers: { ...H(), "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => null);
  if (!r.ok) { const e = new Error("GitHub write failed (" + r.status + ")" + (j && j.message ? ": " + j.message : "")); e.status = r.status; throw e; }
}
// Photo data lives on the "data" branch (vercel.json turns deployments off there), so saving a photo never uses up a site deploy.
// Until the file exists on that branch, the copy on main is read; the first save creates it on the data branch.
const PHOTO_BRANCH = process.env.PHOTO_BRANCH || "data", PHOTO_FILE = "data/photos.json";
async function readPhotos() { const r = await readMenus(PHOTO_FILE, PHOTO_BRANCH); if (r.sha) return r; const m = await readMenus(PHOTO_FILE); return { menus: m.menus, sha: null }; }
async function writePhotos(menus, sha, message) {
  try { await writeMenus(menus, sha, message, PHOTO_FILE, PHOTO_BRANCH); }
  catch (e) { if (e.status === 422 && !sha) e.status = 409; throw e; } // file was created by someone else a moment ago: re-read and retry
}
module.exports = { readMenus, writeMenus, readPhotos, writePhotos };
// build retry 2026-12-04
