// Saved/supplemental menus, stored as data/menus.json in the GitHub repo.
// GET  -> { menus, configured }
// POST -> { action:"save", name, items, source? } or { action:"delete", name }  (needs x-edit-key if EDIT_KEY is set)
// Source check (api/_owncheck.js): a save is shared with everyone when the numbers were read from the restaurant's own website
// (its name is the site's name, or it is the website listed for that location), or from another page whose content checks out
// as being about this restaurant (not a packaged product sharing its name). Anything else is kept private to the person who
// added it, in their own database record (pm:<account id>), and shows them a warning. No approval step. A private menu moves to the
// shared list as soon as a save or edit passes the check (for example re-importing from a page that checks out).
// GET also returns { mine } (the signed-in person's private menus). save/edit/delete reply { menu (shared or null), mine (private or null), id, priv }.
const { readMenus, writeMenus } = require("./_gh");
const db = require("./_db"), { belongs, _t: { hostOf } } = require("./_owncheck");
const privOn = u => db.configured() && u && u.id && u.id !== "owner-key";
const PK = u => "pm:" + u.id;
const readPriv = async u => (privOn(u) ? (await db.getJ(PK(u))) || {} : {});
const writePriv = async (u, m) => { if (!privOn(u)) return; if (Object.keys(m).length) await db.setJ(PK(u), m); else await db.cmd("DEL", PK(u)); };
const NN_PATH = "data/nonut.json";
const norm = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
const n = v => { const x = typeof v === "number" ? v : parseFloat(v); return Number.isFinite(x) && x >= 0 ? Math.round(x * 10) / 10 : null; };
function clean(items) {
  return (Array.isArray(items) ? items : []).slice(0, 400).map(i => ({
    n: String(i.n || i.name || "").trim().slice(0, 120), c: String(i.c || i.category || "").trim().slice(0, 60),
    cal: n(i.cal ?? i.calories), p: n(i.p ?? i.protein), cb: n(i.cb ?? i.carbs), f: n(i.f ?? i.fat), b: String(i.b || i.serving || "").trim().slice(0, 60),
  })).filter(i => i.n && i.cal > 0 && i.p != null);
}
module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!process.env.GITHUB_TOKEN) return req.method === "GET" ? res.status(200).json({ menus: {}, configured: false }) : res.status(501).json({ error: "GITHUB_TOKEN is not set on the server." });
  try {
    if (req.method === "GET") { const { menus } = await readMenus(); let mine = null; try { const w = await require("./_auth").user(req); if (privOn(w)) mine = await readPriv(w); } catch (e) {} let nonut = {}; try { nonut = (await readMenus(NN_PATH)).menus || {}; } catch (e) {} return res.status(200).json({ menus, nonut, configured: true, locked: !!process.env.EDIT_KEY, ...(mine ? { mine } : {}) }); }
    if (req.method !== "POST") return res.status(405).json({ error: "Use GET or POST." });
    const _u = await require("./_auth").need(req, res); if (!_u) return;
    const b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
    const name = String(b.name || "").trim().slice(0, 100), id = norm(name);
    if (!id) return res.status(400).json({ error: "Missing restaurant name." });
    const at = b.at && typeof b.at === "object" ? { la: +b.at.la, lo: +b.at.lo } : null;
    const now = new Date().toISOString(), ci = x => Math.max(0, Math.min(9999, parseInt(x, 10) || 0));
    const reply = (menus, priv, outId, extra) => res.status(200).json({ ok: true, id: outId, menu: menus[outId] || null, mine: priv[outId] || null, priv: !menus[outId] && !!priv[outId], ...(extra || {}) });

    // "No nutrition published": anyone signed in can mark a restaurant that publishes no nutrition anywhere (shared with everyone),
    // with the date checked and where it was checked. "nonut-clear" removes the mark (Re-check, or a menu was saved after all).
    if (b.action === "nonut" || b.action === "nonut-clear") {
      const url = /^https?:\/\//i.test(String(b.url || "").trim()) ? String(b.url).trim().slice(0, 400) : "";
      for (let attempt = 0; attempt < 2; attempt++) {
        const { menus: nn, sha } = await readMenus(NN_PATH);
        if (b.action === "nonut") nn[id] = { name, date: now, ...(url ? { url } : {}) }; else if (nn[id]) delete nn[id]; else return res.status(200).json({ ok: true, nonut: nn });
        try { await writeMenus(nn, sha, (b.action === "nonut" ? "No nutrition published: " : "Cleared no-nutrition mark: ") + name, NN_PATH); return res.status(200).json({ ok: true, nonut: nn }); }
        catch (e) { if (e.status !== 409 || attempt) throw e; }
      }
    }
    if (b.action === "delete") {
      // Your own private copy: anyone can delete it. The shared menu: owner only.
      const priv = await readPriv(_u);
      if (priv[id] && (b.priv || _u.role !== "owner")) { delete priv[id]; await writePriv(_u, priv); const { menus } = await readMenus(); return reply(menus, priv, id); }
      if (_u.role !== "owner") return res.status(403).json({ error: "Only the app owner can delete a shared menu." });
      for (let attempt = 0; attempt < 2; attempt++) {
        const { menus, sha } = await readMenus(); delete menus[id];
        try { await writeMenus(menus, sha, `Menu data: delete ${name}`); return reply(menus, priv, id); } catch (e) { if (e.status === 409 && attempt === 0) continue; throw e; }
      }
    }

    // Merge new items into a menu record (replace=true swaps in a fresh import; otherwise append, skipping same-name duplicates).
    const merge = (cur, items, src, ck, how, rep = !!b.replace) => {
      const keep = rep ? [] : cur.items.filter(o => !items.some(i => norm(i.n) === norm(o.n)));
      const log = [{ t: now, n: items.length, how, replace: rep, u: _u.id, ...(ck ? { check: ck } : {}) }].concat(cur.log || []).slice(0, 10);
      // by = account ids (random, no names or emails) of everyone who added to this menu, so each person's Added tab can show their own
      return { name: cur.name || name, ...(cur.aliases ? { aliases: cur.aliases } : {}), by: [...new Set([...(cur.by || []), _u.id])].slice(0, 50), items: keep.concat(items).slice(0, 600), source: src || cur.source || null, updated: now, log, ...((ck || cur.check) ? { check: ck || cur.check } : {}), ...(cur.own ? { own: cur.own } : {}) };
    };
    // Move a private menu into the shared list (its items join the shared menu; same-name shared items are replaced by the newer ones).
    const promote = (menus, priv, pid, ok) => {
      const pm = priv[pid]; if (!pm) return;
      // Only items read from that website move (v:2, not edited by hand). Typed-in and hand-edited items stay private.
      const its = pm.items.filter(i => i.v === 2 && !i.ed).map(i => ({ ...i, v: ok.how === "content" ? 2 : 1 })), rest = pm.items.filter(i => !(i.v === 2 && !i.ed));
      if (!its.length) return;
      const cur = menus[pid] || { name: pm.name, items: [] };
      menus[pid] = { ...merge(cur, its, pm.source ? { ...pm.source, official: ok.how !== "content" } : null, pm.check || null, "shared", false), own: { how: ok.how, site: ok.site, t: now, ...(ok.reason ? { reason: ok.reason } : {}) } };
      menus[pid].by = [...new Set([...(cur.by || []), ...(pm.by || []), _u.id])].slice(0, 50);
      if (rest.length) { priv[pid] = { ...pm, items: rest, source: null, why: "none", updated: now }; delete priv[pid].reason; } else delete priv[pid];
    };

    if (b.action === "save") {
      const items = clean(b.items);
      if (!items.length) return res.status(400).json({ error: "No valid items (each needs a name, calories and protein)." });
      const src0 = b.source && b.source.url ? String(b.source.url).slice(0, 500) : "";
      // The check runs on the server; whatever the app says about "official" is ignored.
      const ok = src0 && b.source.kind !== "file" ? await belongs(name, src0, at, req, items.map(i => i.n)) : { ok: false, why: "none" };
      const src = src0 ? { url: src0, read: src0, kind: String(b.source.kind || "link").slice(0, 20), t: now, official: ok.ok && ok.how !== "content" } : null;
      // v:1 = imported from the restaurant's own site, v:2 = imported from a third-party site; hand-typed and file/photo additions stay 0
      // v:1 = own site; v:2 = third-party page (shared when its content checked out, otherwise private)
      items.forEach(i => { i.v = src ? (ok.ok && ok.how !== "content" ? 1 : 2) : 0; });
      // check = how the import compared with its source in the app (sent only with imports): ok, items compared, held back, kept anyway
      const ck = b.check && typeof b.check === "object" ? { ok: !!b.check.ok, n: ci(b.check.n), held: ci(b.check.held), kept: ci(b.check.kept), t: now } : null;
      const priv = await readPriv(_u);
      if (ok.ok || !privOn(_u)) {
        for (let attempt = 0; attempt < 2; attempt++) {
          const { menus, sha } = await readMenus();
          menus[id] = merge(menus[id] || { name, items: [] }, items, src, ck, src ? src.kind : "manual");
          if (ok.ok) menus[id].own = { how: ok.how, site: ok.site, t: now, ...(ok.reason ? { reason: ok.reason } : {}) };
          // Your private items for this restaurant that the new import replaces are dropped; if the private copy came from
          // this same site (or is now empty), the rest of it moves into the shared menu too.
          let pChanged = false;
          if (priv[id]) {
            const pm = priv[id]; pm.items = pm.items.filter(o => !items.some(i => norm(i.n) === norm(o.n))); pChanged = true;
            const same = ok.ok && pm.source && pm.source.read && hostOf(pm.source.read) === ok.site;
            if (!pm.items.length) delete priv[id]; else if (same) promote(menus, priv, id, ok);
          }
          try { await writeMenus(menus, sha, `Menu data: save ${name}`); if (pChanged) await writePriv(_u, priv); return reply(menus, priv, id, { check: ok }); }
          catch (e) { if (e.status === 409 && attempt === 0) continue; throw e; }
        }
      }
      // Not the restaurant's own site: keep it private to this account.
      priv[id] = merge(priv[id] || { name, items: [] }, items, src, ck, src ? src.kind : "manual");
      priv[id].why = ok.why === "none" ? "none" : ok.why === "nomatch" ? "nomatch" : "other"; if (ok.reason) priv[id].reason = ok.reason; else delete priv[id].reason;
      if (JSON.stringify(priv).length > 400000) return res.status(413).json({ error: "You have too many private menus saved. Delete some first." });
      await writePriv(_u, priv);
      const { menus } = await readMenus();
      return reply(menus, priv, id, { check: ok });
    }

    if (b.action === "edit") {
      // Edit a menu as the app shows it: shared items first, then your private items (indexes run across both).
      // Rename, change the source link, edit items by index (edits:[{x,...fields}]) and/or remove items by index (remove:[x]).
      // Edited items lose any "imported/verified" flag (v:0) and are marked ed:1, so the app never calls an edited number verified.
      // After an edit the check runs again on where your private copy's numbers were read from; if it passes, it moves to shared.
      // A shared menu's source link can only point at the restaurant's own website.
      for (let attempt = 0; attempt < 2; attempt++) {
        const { menus, sha } = await readMenus(), priv = await readPriv(_u);
        const cur = menus[id], pm = priv[id];
        if (!cur && !pm) return res.status(404).json({ error: "No saved menu with that name." });
        const S = cur ? { ...cur, items: cur.items.map(i => ({ ...i })) } : null, P = pm ? { ...pm, items: pm.items.map(i => ({ ...i })) } : null;
        const L = S ? S.items.length : 0, at2 = x => (x < L ? [S, x] : [P, x - L]);
        let newId = id, sCh = false, pCh = false;
        const nn = b.newName != null ? String(b.newName).trim().slice(0, 100) : "";
        const curName = (S || P).name;
        if (nn && nn !== curName) {
          newId = norm(nn);
          if (!newId) return res.status(400).json({ error: "Name can't be empty." });
          if (newId !== id && (menus[newId] || priv[newId])) return res.status(409).json({ error: "A saved menu named that already exists." });
          for (const M of [S, P]) if (M) { M.name = nn; M.aliases = [...new Set([...(M.aliases || []), curName])].filter(a => norm(a) !== newId).slice(0, 10); }
          sCh = !!S; pCh = !!P;
        }
        if (b.source !== undefined) {
          const u = b.source && b.source.url ? String(b.source.url).trim().slice(0, 500) : "";
          if (u && !/^https?:\/\//i.test(u)) return res.status(400).json({ error: "Source link must start with http:// or https://" });
          const T = S || P;
          if (T === S && u && privOn(_u)) {
            const ok = await belongs(nn || curName, u, at, req, S.items.map(i => i.n));
            if (!ok.ok) return res.status(400).json({ error: "Eat Out couldn't confirm that link is about " + (nn || curName) + ", so it can't be the source of a menu everyone shares." });
          }
          T.source = u ? { ...(T.source || {}), url: u, kind: (T.source && T.source.kind) || "link", t: (T.source && T.source.t) || now, official: T === S } : null;
          if (T === S) sCh = true; else pCh = true;
        }
        let nS = 0, nP = 0;
        for (const e of Array.isArray(b.edits) ? b.edits : []) {
          const x = parseInt(e.x, 10); if (!(x >= 0)) continue; const [M, k] = at2(x); if (!M || !M.items[k]) continue;
          const c = clean([e])[0];
          if (!c) return res.status(400).json({ error: "Each item needs a name, calories and protein." });
          M.items[k] = { ...c, v: 0, ed: 1 }; if (M === S) nS++; else nP++;
        }
        const rm = [...new Set((Array.isArray(b.remove) ? b.remove : []).map(v => parseInt(v, 10)).filter(x => x >= 0))];
        const rS = new Set(rm.filter(x => x < L)), rP = new Set(rm.filter(x => x >= L).map(x => x - L));
        if (S && rS.size) { S.items = S.items.filter((_, x) => !rS.has(x)); nS += rS.size; }
        if (P && rP.size) { P.items = P.items.filter((_, x) => !rP.has(x)); nP += rP.size; }
        if (nS) sCh = true; if (nP) pCh = true;
        if (S && sCh) { S.updated = now; S.log = [{ t: now, n: nS, how: "edit", u: _u.id }].concat(S.log || []).slice(0, 10); }
        if (P && pCh) { P.updated = now; P.log = [{ t: now, n: nP, how: "edit" }].concat(P.log || []).slice(0, 10); }
        if (newId !== id) { delete menus[id]; delete priv[id]; }
        if (S) { if (S.items.length) menus[newId] = S; else delete menus[newId]; }
        if (P) { if (P.items.length) priv[newId] = P; else delete priv[newId]; }
        // Re-run the check on the private copy: where its numbers were read (a changed link alone doesn't count).
        let ok = null;
        if (priv[newId] && P.source && (P.source.read || P.source.url) && P.source.kind !== "file") {
          ok = await belongs(P.name, P.source.read || P.source.url, at, req, P.items.filter(i => i.v === 2 && !i.ed).map(i => i.n));
          if (ok.ok) { promote(menus, priv, newId, ok); sCh = true; pCh = true; }
          else if (priv[newId]) { if (ok.why === "nomatch") priv[newId].why = "nomatch"; if (ok.reason) priv[newId].reason = ok.reason; pCh = true; }
        }
        try {
          if (sCh || newId !== id && S) await writeMenus(menus, sha, `Menu data: edit ${name}${newId !== id ? " -> " + nn : ""}`);
          if (pCh) await writePriv(_u, priv);
          return reply(menus, priv, newId, ok ? { check: ok } : {});
        } catch (e) { if (e.status === 409 && attempt === 0) continue; throw e; }
      }
    }
    return res.status(400).json({ error: "Unknown action." });
  } catch (e) { return res.status(502).json({ error: String(e.message || e).slice(0, 200) }); }
};
