// Shared cache for paid or rate-limited lookups, kept in the same free Upstash database as the rest of the app.
// Everyone shares it: the first person to look something up pays the one request, every later person (and every later visit) reads the saved answer.
// Fails open: if the database is missing or slow, the lookup just runs as before. Keys are prefixed "c:" so they never touch app data.
const db = require("./_db");
const DAY = 86400;
const get = async k => { if (!db.configured()) return null; try { return await db.getJ("c:" + k); } catch (e) { return null; } };
const set = async (k, v, ttlSec) => { if (!db.configured()) return; try { await db.setJ("c:" + k, v, ttlSec); } catch (e) { /* cache is optional */ } };
module.exports = { get, set, DAY };
