// UI smoothness probe. Injected into the page by run.py.
// Records every visible element on every animation frame (position, size and the
// styles that should never jump), plus the top strip (body::before) and layout-shift
// entries, so glitches that only last one frame are caught. Also has a static
// audit for asymmetry: near-miss alignment, uneven gaps, off-center content, etc.
(() => {
  if (window.__ui) return;
  const PROPS = ["borderTopLeftRadius", "borderTopRightRadius", "borderBottomLeftRadius",
    "borderBottomRightRadius", "boxShadow", "borderTopWidth", "borderBottomWidth",
    "borderLeftWidth", "borderTopColor", "outlineWidth", "backgroundColor", "color",
    "fontSize", "fontWeight", "letterSpacing", "opacity", "filter"];
  const STRIP = ["backgroundColor", "boxShadow", "backdropFilter", "opacity", "height"];
  const ids = new WeakMap();
  let next = 0;
  const idOf = el => { let i = ids.get(el); if (!i) { i = ++next; ids.set(el, i); } return i; };
  const label = el => {
    let s = el.tagName.toLowerCase();
    if (el.id) s += "#" + el.id;
    if (typeof el.className === "string" && el.className.trim()) s += "." + el.className.trim().split(/\s+/).slice(0, 3).join(".");
    const p = el.parentElement;
    let ps = "";
    if (p) { ps = p.tagName.toLowerCase() + (p.id ? "#" + p.id : "") + (typeof p.className === "string" && p.className.trim() ? "." + p.className.trim().split(/\s+/)[0] : ""); }
    const t = (el.childElementCount === 0 ? el.textContent : "").trim().slice(0, 24);
    return (ps ? ps + " > " : "") + s + (t ? ` "${t}"` : "");
  };
  const skip = el => el.closest(".leaflet-pane,.leaflet-control-container,script,style,svg *") ;
  const visible = (el, r) => r.width > 0.5 && r.height > 0.5 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;

  function snap() {
    const f = { t: performance.now(), sy: Math.round(scrollY * 10) / 10, anims: document.getAnimations().filter(a => a.playState === "running").length, els: {} };
    for (const el of document.body.querySelectorAll("*")) {
      if (skip(el)) continue;
      const r = el.getBoundingClientRect();
      if (!visible(el, r)) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden") continue;
      const fixed = cs.position === "fixed" || cs.position === "sticky";
      f.els[idOf(el)] = { r: [r.left, r.top, r.width, r.height].map(v => Math.round(v * 10) / 10),
        fx: fixed ? 1 : 0, s: PROPS.map(p => cs[p]), l: label(el) };
    }
    const b = getComputedStyle(document.body, "::before");
    f.strip = b.content && b.content !== "none" ? STRIP.map(p => b[p]) : null;
    return f;
  }

  window.__ui = {
    PROPS, STRIP,
    start() {
      this.frames = []; this.shifts = []; this.on = true;
      try {
        this.po && this.po.disconnect();
        this.po = new PerformanceObserver(l => l.getEntries().forEach(e => {
          if (!e.hadRecentInput) this.shifts.push({ t: e.startTime, v: e.value, src: (e.sources || []).map(s => s.node ? label(s.node) : "?").slice(0, 4) });
        }));
        this.po.observe({ type: "layout-shift", buffered: false });
      } catch (e) {}
      const loop = () => { if (!this.on) return; this.frames.push(snap()); requestAnimationFrame(loop); };
      requestAnimationFrame(loop);
    },
    stop() { this.on = false; return { frames: this.frames, shifts: this.shifts }; },

    // Static audit of the current screen: things that look slightly off.
    audit() {
      const out = [];
      const add = (kind, el, msg) => out.push({ kind, el: label(el), msg });
      const sw = document.scrollingElement.scrollWidth;
      if (sw > innerWidth + 1) out.push({ kind: "overflow", el: "page", msg: `page is ${sw}px wide on a ${innerWidth}px screen (sideways scroll)` });
      const els = [...document.body.querySelectorAll("*")].filter(el => !skip(el));
      const vis = els.map(el => [el, el.getBoundingClientRect(), getComputedStyle(el)])
        .filter(([el, r, cs]) => visible(el, r) && cs.visibility !== "hidden" && +cs.opacity > 0.05);
      const isBox = cs => cs.backgroundColor !== "rgba(0, 0, 0, 0)" || parseFloat(cs.borderTopWidth) > 0 || cs.boxShadow !== "none";
      for (const [el, r, cs] of vis) {
        // clipped text
        if (el.childElementCount === 0 && el.textContent.trim() && cs.overflow !== "visible" && cs.textOverflow !== "ellipsis" && el.scrollWidth > el.clientWidth + 1)
          add("clipped-text", el, `text is ${el.scrollWidth - el.clientWidth}px wider than its box and gets cut off`);
        // spills past its box parent
        const p = el.parentElement;
        if (p && p !== document.body) {
          const pr = p.getBoundingClientRect(), pcs = getComputedStyle(p);
          if (isBox(pcs) && pcs.overflow === "visible" && (r.right > pr.right + 1 || r.left < pr.left - 1) && el.textContent.trim() && cs.position !== "absolute")
            add("spill", el, `sticks out of its box by ${Math.round(Math.max(r.right - pr.right, pr.left - r.left))}px`);
        }
        // blurry images
        if (el.tagName === "IMG" && el.complete && el.naturalWidth) {
          const need = r.width * devicePixelRatio;
          if (el.naturalWidth < need * 0.75) add("blurry-image", el, `image is ${el.naturalWidth}px wide but shown at ${Math.round(need)} device px (${Math.round(el.naturalWidth / need * 100)}% sharpness)`);
          // .tuic: the tour app-icon tile is lifted like the header logo tile and floating buttons (owner approved keeping it)
          if (cs.boxShadow !== "none" && !el.matches(".tuic")) add("image-shadow", el, `image has a shadow: ${cs.boxShadow}`);
        }
        // box with centered single child that is off-center
        const kids = [...el.children].filter(k => { const kr = k.getBoundingClientRect(); return kr.width > 0 && getComputedStyle(k).position !== "absolute"; });
        if (isBox(cs) && el.tagName !== "svg" && (el.textContent.trim() || kids.length) && r.width < innerWidth - 4 && r.height < 120 && !el.querySelector("input,select,textarea")) {
          const rg = document.createRange(); rg.selectNodeContents(el);
          const kr = rg.getBoundingClientRect();
          if (!kr.width) continue;
          const pb = getComputedStyle(el, "::before"), pw = pb.content && pb.content !== "none" && pb.content !== "normal" ? (parseFloat(pb.width) || 0) + (parseFloat(cs.columnGap) || 0) : 0; // a ::before glyph (check mark) is part of the centered group
          const dl = kr.left - r.left - pw, dr = r.right - kr.right, dt = kr.top - r.top, db = r.bottom - kr.bottom;
          const centeredX = cs.justifyContent === "center" || cs.textAlign === "center" || (cs.display.includes("grid") && cs.placeItems.includes("center"));
          const centeredY = cs.alignItems === "center" || (cs.display.includes("grid") && cs.placeItems.includes("center"));
          if (centeredX && Math.abs(dl - dr) > 1.5) add("off-center", el, `content is ${Math.abs(dl - dr).toFixed(1)}px off center left/right (${dl.toFixed(1)} vs ${dr.toFixed(1)})`);
          // a single short glyph (badge number) is centered by its ink, not its font box; a one-sided border is a divider with its own padding
          const glyph = !el.childElementCount && el.textContent.trim().length <= 3, divider = cs.borderTopWidth !== cs.borderBottomWidth;
          if (centeredY && !glyph && !divider && Math.abs(dt - db) > 1.5) add("off-center", el, `content is ${Math.abs(dt - db).toFixed(1)}px off center top/bottom (${dt.toFixed(1)} vs ${db.toFixed(1)})`);
        }
        // siblings that should match
        const sib = [...el.children].map(k => [k, k.getBoundingClientRect(), getComputedStyle(k)]).filter(([k, kr, kc]) => kr.width > 0 && kr.height > 0 && kc.position !== "absolute");
        if (sib.length >= 2 && el.tagName !== "svg") {
          const groups = {};
          sib.forEach(x => { const key = x[0].tagName + "|" + (typeof x[0].className === "string" ? x[0].className.trim() : ""); (groups[key] = groups[key] || []).push(x); });
          for (const g of Object.values(groups)) {
            if (g.length < 2) continue;
            // same row: heights should match
            const rows = {};
            g.forEach(x => { const k = Math.round(x[1].top); (rows[k] = rows[k] || []).push(x); });
            for (const row of Object.values(rows)) {
              if (row.length < 2) continue;
              const hs = row.map(x => x[1].height), mn = Math.min(...hs), mx = Math.max(...hs);
              if (mx - mn > 1 && mx - mn < 30) add("uneven-size", row[0][0], `${row.length} matching items in one row have different heights (${mn.toFixed(1)}–${mx.toFixed(1)}px)`);
            }
            // corner radius should match
            const rads = new Set(g.map(x => x[2].borderTopLeftRadius));
            if (rads.size > 1 && isBox(g[0][2])) add("uneven-corners", g[0][0], `matching items have different corner rounding: ${[...rads].join(", ")}`);
            // gaps between consecutive items should match (vertical lists and rows)
            for (const axis of ["y", "x"]) {
              const s = g.slice().sort((a, b) => axis === "y" ? a[1].top - b[1].top : a[1].left - b[1].left);
              const same = axis === "y" ? s.every(x => Math.abs(x[1].left - s[0][1].left) < 2) : s.every(x => Math.abs(x[1].top - s[0][1].top) < 2);
              if (!same || s.length < 3) continue;
              const gaps = [];
              for (let i = 1; i < s.length; i++) gaps.push(axis === "y" ? s[i][1].top - s[i - 1][1].bottom : s[i][1].left - s[i - 1][1].right);
              const mn = Math.min(...gaps), mx = Math.max(...gaps);
              if (mn >= 0 && mx - mn > 1.5 && mx - mn < 20) add("uneven-gaps", g[0][0], `spacing between matching items varies (${gaps.map(v => v.toFixed(1)).join(", ")}px)`);
            }
          }
        }
      }
      // near-miss alignment: left edges of text inside the same card that are 0.5–4px apart
      const cards = vis.filter(([el, r, cs]) => isBox(cs) && r.width > 200 && r.height > 40);
      for (const [card, cr] of cards) {
        const lefts = [];
        // only text whose nearest card is this card (text in separate sub-cards is not meant to line up)
        // centered text (numbers in chips, badges) is not meant to line up with left-aligned text
        const centeredIn = e => { const c = getComputedStyle(e.parentElement); return c.textAlign === "center" || c.justifyContent === "center" || c.alignItems === "center" && c.flexDirection === "column"; };
        const home = e => { for (let a = e.parentElement; a; a = a.parentElement) { const c = getComputedStyle(a), b = a.getBoundingClientRect(); if (isBox(c) && b.width > 200 && b.height > 40) return a; } return null; };
        for (const [el, r] of vis) if (el.childElementCount === 0 && el.textContent.trim() && card.contains(el) && el !== card && home(el) === card && !centeredIn(el)) lefts.push([Math.round((r.left - cr.left) * 10) / 10, el]);
        const xs = [...new Set(lefts.map(x => x[0]))].sort((a, b) => a - b);
        for (let i = 1; i < xs.length; i++) if (xs[i] - xs[i - 1] >= 0.5 && xs[i] - xs[i - 1] <= 4 && xs[i] < cr.width / 2) {
          const a = lefts.find(x => x[0] === xs[i - 1])[1], b = lefts.find(x => x[0] === xs[i])[1];
          add("near-miss-align", card, `text edges almost line up but are ${(xs[i] - xs[i - 1]).toFixed(1)}px apart: ${label(a)} / ${label(b)}`);
        }
      }
      // placeholders (gray hint text in boxes) follow the same capitals rule
      for (const inp of document.querySelectorAll("input[placeholder],textarea[placeholder]")) {
        const ph = inp.getAttribute("placeholder"); if (!ph || /:\/\//.test(ph)) continue;
        const low = ph.split(/\s+/).map(w => w.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, "")).filter(w => /^[a-z]/.test(w) && !/^(g|mi|cal|oz|kg|lb|km|x|min|am|pm)$/.test(w));
        if (low.length) add("capitals", inp, `placeholder "${ph}" has lowercase words: ${low.join(", ")}`);
      }
      // every word in buttons and headers starts with a capital (descriptions in <span>/<small> are not labels)
      const UNITS = new Set(["g", "mi", "cal", "oz", "kg", "lb", "km", "x", "min", "am", "pm"]);
      for (const [el] of vis) {
        if (!el.matches("button,[role=button],h1,h2,h3,h4,.shh b,.tgl,.pri,.addb,a.btn,.toast,.crvh span,a[href='#']")) continue;
        if (el.querySelector("div,p,ul") && !el.matches("h1,h2,h3,h4")) continue; // whole-row buttons (food rows) are not labels
        if (el.closest("button,[role=button],h1,h2,h3,h4") !== el && el.matches("b")) {} // bold title inside a row button: checked as part of the button
        let txt = "";
        const walk = n => { for (const c of n.childNodes) { if (c.nodeType === 3) txt += " " + c.textContent; else if (c.nodeType === 1 && !c.matches("span.mu,small,.mu,p,input,select,textarea,svg,.sub") && !(c.tagName === "SPAN" && el.querySelector("b"))) walk(c); } };
        walk(el);
        const tt = getComputedStyle(el).textTransform;
        if (tt === "uppercase" || tt === "capitalize") continue;
        const bad = txt.replace(/['’]s\b/g, "").split(/[\s/]+/).map(w => w.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ""))
          .filter(w => w && /^[a-z]/.test(w) && !/\d/.test(w) && !UNITS.has(w));
        if (bad.length) add("capitals", el, `"${txt.trim().replace(/\s+/g, " ").slice(0, 60)}" has lowercase words: ${bad.join(", ")}`);
      }
      // de-dup
      const seen = new Set();
      return out.filter(o => { const k = o.kind + o.el + o.msg; if (seen.has(k)) return false; seen.add(k); return true; });
    }
  };
})();
