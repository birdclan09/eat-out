// Turns a menu/nutrition page, PDF or screenshot (or a web search) into a list of items for the user to review.
// Uses the Anthropic API (ANTHROPIC_API_KEY). Nothing is saved here; the app saves via /api/menus after review.
const MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
const PROMPT = `Extract nutrition facts for menu items from the source. Return ONLY compact JSON on a single line (no indentation, no prose) in exactly this shape:
{"items":[["name","category","serving",calories,protein,carbs,fat]],"notes":["",""]}
Each item is one array in that order. Use null for carbs or fat if not stated, and "" for category or serving if not stated.
Rules: only include items where the source states calories and protein (grams). Never estimate or invent numbers. Use the numbers exactly as printed; if protein (or carbs or fat) is printed as "<1", "less than 1" or "trace", still include the item and enter 0 for that value (never skip an item for that reason), and add one short note naming how many items had "<1" and that they were saved as 0; if a size is listed, make the size part of the item name. Carbs and fat may be null if not stated. "notes" is a list of at most 5 short plain-English bullets (under 15 words each) the user should double-check: first the date or revision shown on the source if any, then any items whose printed numbers look inconsistent (name the item), then anything skipped. Leave it as [] if nothing needs checking.`;
const MATCH = `You are matching menu items to a restaurant's official nutrition source. WANTED items are listed below, one per line as: index|name|calories|protein_g|carbs_g|fat_g. They came from an unreliable online database, so names and numbers may be slightly off; the size (small, medium, large) matters.
For each wanted item, find the same item and size in the source. Return ONLY compact JSON on one line: {"items":[["name as printed in the source",index,"serving",calories,protein,carbs,fat]],"source":"URL of the page or PDF the numbers came from","notes":[]}. The second value of each item is the WANTED index (a number). Use null for carbs or fat if not stated. Use the numbers exactly as printed (treat "<1" or "trace" as 0). Never estimate or invent numbers. Include only wanted items you actually found in the source, and skip the rest. If two or more wanted lines are the same menu item (the same dish at the same size, just spelled differently), return one entry for EACH of those indexes, repeating the same official numbers. Prefer the restaurant's own nutrition guide; only use a third-party page if the restaurant's own numbers cannot be found, and say so in "notes". If the source has the item at several sizes, return the size that matches the wanted name. "notes" is up to 3 short plain-English bullets (the date of the source, and whether it is the restaurant's own); never mention index numbers in the notes.`;
const { loadUrl, HDR } = require("./_src");

// Reads the model's reply. If the JSON is cut off (a very long table) or has stray text, keep every complete item.
function parseOut(text, truncated) {
  const a = text.indexOf("{"), z = text.lastIndexOf("}");
  if (a < 0) throw new Error("Couldn't find any menu items in that source.");
  if (!truncated && z > a) { try { return JSON.parse(text.slice(a, z + 1)); } catch (e) { /* fall through to salvage */ } }
  const it = text.indexOf('"items"'), k = it < 0 ? -1 : text.indexOf("[", it);
  const fail = () => new Error("The result couldn't be read. Try again or use a smaller source.");
  if (k < 0) throw fail();
  const items = []; let depth = 0, start = -1, inStr = false, esc = false, closed = false;
  for (let p = k + 1; p < text.length; p++) {
    const ch = text[p];
    if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') { inStr = true; continue; }
    if (ch === "[" || ch === "{") { if (depth === 0) start = p; depth++; }
    else if (ch === "]" || ch === "}") {
      if (depth === 0) { closed = ch === "]"; break; }
      depth--;
      if (depth === 0 && start >= 0) { try { items.push(JSON.parse(text.slice(start, p + 1))); } catch (e) { /* skip one bad item */ } start = -1; }
    }
  }
  if (!items.length) throw fail();
  const m = text.match(/"notes"\s*:\s*"((?:[^"\\]|\\.)*)"/), sr = text.match(/"source"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  return { items, notes: m ? m[1] : "", source: sr ? sr[1] : undefined, partial: truncated || !closed };
}

async function run(content, tools) {
  const messages = [{ role: "user", content }];
  const trace = { queries: [], hosts: [], urls: [], errors: [] };
  let j, text = "";
  for (let turn = 0; turn < 4; turn++) {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, max_tokens: 16000, messages, ...(tools ? { tools } : {}) }),
    });
    j = await r.json().catch(() => null);
    if (!r.ok || !j) throw new Error("Claude API: " + ((j && j.error && j.error.message) || r.status));
    for (const b of j.content || []) {
      if (b.type === "server_tool_use" && b.input && b.input.query) trace.queries.push(String(b.input.query));
      if (b.type === "web_search_tool_result") {
        if (Array.isArray(b.content)) b.content.forEach(x => { try { trace.hosts.push(new URL(x.url).hostname.replace(/^www\./, "")); trace.urls.push(x.url); } catch (e) {} });
        else if (b.content && b.content.error_code) trace.errors.push(b.content.error_code);
      }
    }
    text = (j.content || []).filter(b => b.type === "text").map(b => b.text).join("\n");
    if (j.stop_reason !== "pause_turn") break;
    messages.push({ role: "assistant", content: j.content });
  }
  trace.hosts = [...new Set(trace.hosts)].slice(0, 6);
  return { j, text, trace };
}
async function ask(content, tools) {
  const { j, text, trace } = await run(content, tools);
  try { const o = parseOut(text, j.stop_reason === "max_tokens"); o.trace = trace; return o; }
  catch (e) {
    const peek = text.replace(/\s+/g, " ").slice(0, 160) || "(empty reply)";
    const err = new Error(e.message + " [stop: " + (j.stop_reason || "?") + "; reply began: " + peek + "]");
    err.trace = trace; err.reply = text;
    throw err;
  }
}


// Pages whose nutrition is posted as pictures (label screenshots, one per menu tab): download the page's images and have Claude
// read them in batches. Each image comes with its file name and the nearest text before it on the page, plus the page's own
// item list in order, so each label can be tied to its item.
const IMGP = `The images below are pictures from a restaurant's nutrition page, in the order they appear on the page. Some are nutrition-facts labels; ignore any that are not (photos, logos, banners).
Name each label's item using, in this order: (1) an item name printed in the image itself; (2) an item name in the image's file name; (3) the nearby page text given with the image, when it is an item name; (4) the menu item at the same position in its section of the PAGE TEXT list (the page lists items in sections, and its label images follow the same order within each section). If none of these tells you the item, name it "Unnamed item (image N)" using the image number.
Use the PAGE TEXT section heading as the category. When one image shows several sizes side by side (for example 16oz and 24oz), return one item per size: put the size in serving and add it to the name, like "Classic Açaí (16 oz)". In notes, list any image numbers you had to name by position or could not name.`;
async function getImg(u) {
  const c = new AbortController(), tm = setTimeout(() => c.abort(), 15000);
  try {
    const r = await fetch(u, { signal: c.signal, redirect: "follow", headers: { ...HDR, Accept: "image/png,image/jpeg,image/webp,image/gif,*/*;q=0.5" } });
    if (!r.ok) return null;
    let type = (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase().replace("jpg", "jpeg");
    const buf = Buffer.from(await r.arrayBuffer());
    if (!/^image\/(png|jpeg|gif|webp)$/.test(type)) type = buf[0] === 0x89 ? "image/png" : buf[0] === 0xff ? "image/jpeg" : buf.slice(8, 12).toString() === "WEBP" ? "image/webp" : "";
    if (!type || buf.length < 8000 || buf.length > 3.7e6) return null; // tiny = icons; the API caps each image at 5 MB once encoded
    return { mime: type, data: buf.toString("base64") };
  } catch (e) { return null; } finally { clearTimeout(tm); }
}
async function readImages(name, d, emit) {
  const list = d.images.slice(0, 64), got = new Array(list.length);
  emit({ step: 2, msg: "This page shows its nutrition as pictures. Downloading " + list.length + " images" });
  for (let k = 0; k < list.length; k += 8) await Promise.all(list.slice(k, k + 8).map((im, x) => getImg(im.url).then(r => { got[k + x] = r; })));
  const ok = list.map((im, k) => ({ ...im, n: k + 1, img: got[k] })).filter(x => x.img);
  if (!ok.length) return null;
  const pageText = "PAGE TEXT (item names in page order):\n" + d.text.slice(0, 12000);
  const batches = []; for (let k = 0; k < ok.length; k += 8) batches.push(ok.slice(k, k + 8));
  emit({ step: 2, msg: "Reading " + ok.length + " label images" + (batches.length > 1 ? " in " + batches.length + " batches" : "") });
  let done = 0;
  const res = await Promise.all(batches.map(bt => {
    const content = [{ type: "text", text: "Restaurant: " + name + "\n\n" + pageText + "\n\nThis batch has images " + bt[0].n + " to " + bt[bt.length - 1].n + " of " + list.length + " on the page." }];
    for (const im of bt) {
      content.push({ type: "text", text: "IMAGE " + im.n + " — file name: " + im.file + (im.alt ? "; alt text: " + im.alt : "") + (im.near ? "; nearest page text before it: " + im.near : "") });
      content.push({ type: "image", source: { type: "base64", media_type: im.img.mime, data: im.img.data } });
    }
    content.push({ type: "text", text: IMGP + "\n\n" + PROMPT });
    return ask(content).catch(() => ({ items: [], notes: [] })).then(o => { done++; emit({ step: 2, msg: "Read " + done + " of " + batches.length + " batches" }); return o; });
  }));
  const items = [].concat(...res.map(o => o.items || []));
  const notes = [].concat(...res.map(o => Array.isArray(o.notes) ? o.notes : o.notes ? [o.notes] : [])).map(x => String(x).trim()).filter(Boolean);
  const failed = res.filter(o => !(o.items || []).length).length;
  return { items, notes: [ "This page posts its nutrition as label pictures, so I read " + ok.length + " of its images." + (ok.length < list.length ? " " + (list.length - ok.length) + " couldn't be downloaded." : "") + (failed ? " " + failed + " batch" + (failed > 1 ? "es" : "") + " returned no items." : "") , ...notes.slice(0, 4)] };
}
const { candidates, isOwn } = require("./_find");
const BLOCK = d => d.kind === "pdf" ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: d.data } } : d.kind === "image" ? { type: "image", source: { type: "base64", media_type: d.mime, data: d.data } } : { type: "text", text: "SOURCE PAGE TEXT:\n" + d.text };
// Step 1: a small web search only to locate the restaurant's official site / guide. Step 2: read its newest nutrition guide in full.
async function findOfficial(name, near, emit, prompt, seen) {
  const t0 = Date.now();
  emit({ step: 1, msg: "Looking for the official website" });
  const r = await run([{ type: "text", text: `Find the official website of the restaurant "${name}"${near ? " near " + String(near).slice(0, 60) : ""} and its own published nutrition (or nutrition and allergen) guide, usually a PDF on the restaurant's own domain. Reply with ONLY URLs, one per line: any official nutrition guide PDF or nutrition page first, then the official homepage. No other text.` }], [{ type: "web_search_20250305", name: "web_search", max_uses: 3 }]);
  const said = (r.text.match(/https?:\/\/[^\s)"'<>\]]+/g) || []).map(u => u.replace(/[.,;]+$/, ""));
  emit({ step: 1, msg: "Checking the official site for its nutrition guide" });
  const cands = await candidates(name, [...said, ...(r.trace.urls || [])], loadUrl);
  if (seen) seen.push(...cands, ...said.filter(u => isOwn(name, u)));
  let best = null;
  // Read the two newest guides and keep the one with more items: the newest file can be a seasonal or regional edition.
  for (const u of cands.slice(0, 2)) {
    if (best && Date.now() - t0 > 110000) break;
    try {
      let hh = ""; try { hh = new URL(u).hostname.replace(/^www\./, ""); } catch (e) {}
      emit({ step: 2, msg: best ? "Comparing with another edition" : "Reading the nutrition guide on " + hh });
      const d = await loadUrl(u);
      const o = await ask([BLOCK(d), { type: "text", text: `Restaurant: ${name}\n\n${prompt || PROMPT}` }]);
      if ((o.items || []).length > (best ? best.out.items.length : 0)) best = { out: o, url: u, kind: d.kind };
    } catch (e) { /* this candidate had no usable numbers; try the next */ }
  }
  return best ? Object.assign(best, { trace: r.trace }) : null;
}

const AGG = /(yelp|facebook|instagram|tripadvisor|mynetdiary|bigoven|doordash|ubereats|grubhub|toasttab|toast\.app|opentable|tock|mapquest|aaa\.com|reddit|pinterest|tiktok|youtube|findmeglutenfree|restaurantguru|restaurantji|singleplatform|menuxp|nutritionix|fatsecret|calorieking|myfitnesspal|wikipedia|google|slugmag|utahstories|gastronomic|everyday\.vegas)/i;
// Finds the restaurant's own host among the search results (its name appears in the host), then reads it and its nutrition/menu links.
async function openOwnSite(name, urls) {
  const own = [];
  for (const u of urls) { try { const h = new URL(u).hostname.replace(/^www\./, ""); if (!AGG.test(h) && isOwn(name, u) && !own.includes(u)) own.push(u); } catch (e) { /* skip */ } }
  const tried = new Set(); let calls = 0;
  for (const start of own.slice(0, 2)) {
    let d; try { d = await loadUrl(start); } catch (e) { continue; }
    const queue = [{ url: start, d }];
    for (const l of (d.links || []).slice(0, 12)) if (/nutrition|calorie|allergen|\.pdf/i.test(l)) queue.push({ url: l }); 
    for (const l of (d.links || []).slice(0, 12)) if (!/nutrition|calorie|allergen|\.pdf/i.test(l)) queue.push({ url: l });
    for (const q of queue) {
      if (tried.has(q.url) || calls >= 4) continue; tried.add(q.url);
      let dd = q.d; if (!dd) { try { dd = await loadUrl(q.url); } catch (e) { continue; } }
      calls++;
      const content = [dd.kind === "pdf" ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: dd.data } } : dd.kind === "image" ? { type: "image", source: { type: "base64", media_type: dd.mime, data: dd.data } } : { type: "text", text: "SOURCE PAGE TEXT:\n" + dd.text }, { type: "text", text: "Restaurant: " + name + "\n\n" + PROMPT }];
      try { const o = await ask(content); if ((o.items || []).length) return { out: o, url: q.url }; } catch (e) { /* no numbers on this page */ }
    }
  }
  return null;
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(501).json({ error: "ANTHROPIC_API_KEY is not set on the server." });
  const _u = await require("./_auth").need(req, res); if (!_u) return; { let b0 = {}; try { b0 = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {}; } catch (e) {} const q = await require("./_auth").useAi(_u, !!b0.bulk); if (!q.ok) return res.status(q.code || 429).json({ error: q.error }); }
  // Progress: with header x-stream:1 the reply is newline-delimited JSON: {step,msg} events, {hb:1} keep-alives, then {final,code}.
  const stream = req.headers["x-stream"] === "1";
  let started = false, beat = null;
  const emit = o => { if (!stream) return; if (!started) { res.statusCode = 200; res.setHeader("Content-Type", "application/x-ndjson"); res.setHeader("X-Accel-Buffering", "no"); started = true; } try { res.write(JSON.stringify(o) + "\n"); } catch (e) {} };
  const send = (code, obj) => { clearInterval(beat); if (!stream) return res.status(code).json(obj); emit({ final: obj, code }); res.end(); };
  if (stream) { emit({ step: 1, msg: "Starting" }); beat = setInterval(() => emit({ hb: 1 }), 8000); }
  try {
    const b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
    const name = String(b.name || "").slice(0, 100);
    // mode "match": look up only the wanted items (the user picked near-duplicates) in the official source; same pipeline as "search".
    let matchPrompt = "";
    if (b.mode === "match") {
      const want = (Array.isArray(b.want) ? b.want : []).slice(0, 100);
      if (!want.length) return send(400, { error: "No items to look up." });
      matchPrompt = MATCH + "\n\nWANTED ITEMS:\n" + want.map((w, x) => [x, String(w[0] || "").replace(/\|/g, "/").slice(0, 120), w[1] ?? "", w[2] ?? "", w[3] ?? "", w[4] ?? ""].join("|")).join("\n");
      b.mode = "search";
    }
    let content, tools, source = null, pics = null;
    if (b.mode === "search") {
      if (!name) return send(400, { error: "Missing restaurant name." });
      tools = [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }];
      if (matchPrompt) content = [{ type: "text", text: `Restaurant: "${name}"${b.near ? " near " + String(b.near).slice(0, 60) : ""}. Find its own published nutrition numbers (official website or nutrition PDF first) for the wanted items below. It is a restaurant; ignore grocery or packaged products that share its brand name. If a wanted item is a packaged product (like seeds or chips sold in stores) rather than something this restaurant serves, leave it out and say so in notes.\n\n${matchPrompt}` }];
      else content = [{ type: "text", text: `Find published nutrition information (calories, protein, carbs, fat) for the menu of the restaurant "${name}"${b.near ? " near " + String(b.near).slice(0, 60) : ""}. First choice: the restaurant's own website or official nutrition PDF. If it has no nutrition numbers, you may use a third-party page that republishes the restaurant's published nutrition numbers (for example a nutrition database or a delivery/menu listing that shows calories and protein). Never use pages that say their numbers are estimates or AI-generated, and skip reviews and forums. Make sure the page is for this restaurant, not a grocery or packaged product that shares its brand name (for example Spitz the Mediterranean restaurant, not Spitz sunflower seeds). Use ONE best page for all items, and copy numbers exactly as printed there. Add "source":"<the exact URL you used>" to the JSON. If no page has real nutrition numbers, return {"items":[],"notes":["No page with published nutrition numbers was found."]} and do not guess.\n\n${PROMPT}` }];
    } else if (b.mode === "file") {
      if (!b.data || !/^(application\/pdf|image\/(png|jpeg|gif|webp))$/.test(b.mime)) return send(400, { error: "Upload a PDF, PNG or JPEG." });
      content = [b.mime === "application/pdf" ? { type: "document", source: { type: "base64", media_type: b.mime, data: b.data } } : { type: "image", source: { type: "base64", media_type: b.mime, data: b.data } }, ...(Array.isArray(b.more) ? b.more : []).filter(m => m && m.data && /^image\/(png|jpeg|gif|webp)$/.test(m.mime)).slice(0, 5).map(m => ({ type: "image", source: { type: "base64", media_type: m.mime, data: m.data } })), { type: "text", text: `Restaurant: ${name}\n\n${PROMPT}` }];
      source = { kind: "file" };
    } else {
      const d = await loadUrl(String(b.url || ""));
      if (d.kind === "text" && d.images && d.images.length) pics = d;
      source = { url: String(b.url), kind: d.kind === "text" ? "page" : d.kind };
      content = [d.kind === "pdf" ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: d.data } } : d.kind === "image" ? { type: "image", source: { type: "base64", media_type: d.mime, data: d.data } } : { type: "text", text: "SOURCE PAGE TEXT:\n" + d.text }, { type: "text", text: `Restaurant: ${name}\n\n${PROMPT}` }];
    }
    let out, official = null; const seenOwn = [];
    if (b.mode === "search") { try { official = await findOfficial(name, b.near, emit, matchPrompt, seenOwn); } catch (e) { official = null; } }
    if (b.mode !== "search") emit({ step: 2, msg: b.mode === "file" ? "Reading your file" : "Reading the page" });
    if (official) out = official.out;
    else if (b.mode === "search") { emit({ step: 1, msg: "Searching the web for nutrition numbers" }); out = await ask(content, tools).catch(e => (e.trace ? { items: [], notes: [], trace: e.trace } : Promise.reject(e))); }
    else if (pics) { out = await readImages(name, pics, emit); if (!out || !(out.items || []).length) { const n0 = out ? out.notes : []; out = await ask(content, tools).catch(() => ({ items: [], notes: [] })); out.notes = [].concat(n0 || [], out.notes || []); } }
    else out = await ask(content, tools).catch(e => (b.mode === "search" && e.trace ? { items: [], notes: [], trace: e.trace } : Promise.reject(e)));
    let opened = null;
    if (b.mode === "search" && !(out.items || []).length) {
      // The search tool only returns excerpts. Open the restaurant's own site (and its nutrition/menu links) and read them in full.
      emit({ step: 2, msg: "Opening the restaurant's own site" });
      const r = await openOwnSite(name, (out.trace && out.trace.urls) || []);
      if (r) { out = Object.assign(r.out, { trace: out.trace }); opened = r.url; }
    }
    const num = v => { const x = parseFloat(v); return Number.isFinite(x) && x >= 0 ? x : null; };
    const row = i => Array.isArray(i) ? { name: i[0], category: i[1], serving: i[2], calories: i[3], protein: i[4], carbs: i[5], fat: i[6] } : (i || {});
    const notes = [].concat(out.partial ? ["Only part of this source could be read (it was very long), so some items are missing."] : [], Array.isArray(out.notes) ? out.notes : out.notes ? [out.notes] : []).map(x => String(x).trim()).filter(Boolean).slice(0, 6);
    const items = (out.items || []).map(row).map(i => ({ n: String(i.name || "").trim(), c: String(i.category || "").trim(), b: String(i.serving || "").trim(), cal: num(i.calories), p: num(i.protein), cb: num(i.carbs), f: num(i.fat) })).filter(i => i.n && i.cal > 0 && i.p != null);
    if (b.mode === "search" && out.source) source = { url: String(out.source), kind: "search" };
    if (opened) { source = { url: opened, kind: "page" }; notes.unshift("Search found no numbers in its excerpts, so I opened the restaurant's own site and read this page in full."); }
    if (official) { source = { url: official.url, kind: official.kind === "pdf" ? "pdf" : "page" }; let h = ""; try { h = new URL(official.url).hostname.replace(/^www\./, ""); } catch (e) {} notes.unshift("Found the restaurant's own nutrition guide" + (h ? " on " + h : "") + " and read it in full."); }
    const tr = out.trace;
    if (b.mode === "search" && tr && !opened && !official) notes.push(!tr.queries.length ? "The search tool did not run a single search." : "Searched " + tr.queries.length + " time" + (tr.queries.length > 1 ? "s" : "") + (tr.hosts.length ? ", saw: " + tr.hosts.join(", ") : ", no pages came back") + "." + (tr.errors.length ? " Search error: " + [...new Set(tr.errors)].join(", ") + "." : ""));
    if (!items.length) {
      // The restaurant's own nutrition page that we could open but not read (numbers drawn in by JavaScript, like Zao's): the app then guides
      // the user to screenshot it and import the screenshots.
      const nut = u => /nutrition|calorie|allergen/i.test(u);
      let guide = b.mode === "url" && source && source.kind === "page" ? String(b.url) : "";
      if (b.mode === "search") guide = [...seenOwn, ...((out.trace && out.trace.urls) || [])].find(u => { try { return isOwn(name, u) && nut(u) && !/\.pdf$/i.test(new URL(u).pathname); } catch (e) { return false; } }) || "";
      return send(200, { items: [], notes: notes.length ? notes : ["No items with calories and protein were found."], source, guide });
    }
    return send(200, { items, notes, source });
  } catch (e) {
    const t = e.trace;
    const extra = t ? " [searched " + t.queries.length + "x" + (t.errors.length ? "; error " + t.errors.join(",") : "") + "]" : "";
    return send(502, { error: (String(e.message || e) + extra).slice(0, 260) });
  }
};
