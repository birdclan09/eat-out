#!/usr/bin/env python3
"""Eat Out UI smoothness check.

Runs the app in a phone-sized browser with fake server data and looks for the
kinds of glitches a person notices on their phone:

  * flash      - a transition shows something that is in neither the starting
                 screen nor the ending screen (e.g. the Profile page showing
                 through for a moment). Found by filming the transition in slow
                 motion and comparing every frame against the start and end.
  * jump       - an element moves or resizes in one frame instead of sliding
                 (e.g. a card growing when its data finishes loading).
  * flutter    - something moves back and forth or a style changes and changes
                 back during a motion.
  * style      - corners, shadow, border, font size/weight or colors change on
                 something that should stay the same while it moves.
  * audit      - static asymmetry on each screen: off-center content, uneven
                 gaps or heights, almost-aligned edges, clipped text, blurry
                 images, shadows under images, sideways page scroll.
  * wizard     - clicks through every screen of the "Your Rules" setup wizard and
                 checks layout, alignment, wraps, overflow, toasts and what gets saved.
  * labels     - every word in a button, header, empty-state or pop-up title starts
                 with a capital letter.

Usage:  python3 tests/ui/run.py [--dir PATH] [--only tour,card,load,scroll,audit,wizard,labels] [--out DIR]
Exit code 1 if any problem is found. Contact sheets are saved to --out for review.
"""
import argparse, asyncio, html, io, json, os, re, sys, time
from pathlib import Path
from playwright.async_api import async_playwright
from PIL import Image, ImageChops, ImageDraw, ImageStat

HERE = Path(__file__).resolve().parent
ORIGIN = "http://eo.test"
W, H, DPR = 393, 852, 3
HOME = (40.6143, -111.982)  # next to the built-in West Jordan restaurants

NEAR = [  # built-in restaurants plus map-only ones, all within 1 mile of HOME
    ("Rumbi Island Grill", "7251 S Plaza Center Dr", 40.6195, -111.9788, 0.4),
    ("Chipotle", "3849 W Campus Dr", 40.6143, -111.982, 0.05),
    ("Costa Vida", "3812 W 7800 S", 40.6099, -111.9817, 0.3),
    ("In-N-Out Burger", "7785 S Jordan Lndg Blvd", 40.6098, -111.9859, 0.35),
    ("Ming's Garden", "7000 S Redwood Rd", 40.6170, -111.9850, 0.25),
    ("Panda Express", "3800 W Center Park Dr", 40.6120, -111.9790, 0.2),
    ("Cafe Rio", "3900 W 7800 S", 40.6105, -111.9870, 0.4),
]
PLACE = {"found": True, "count": 3, "place": {"name": "Rumbi Island Grill", "la": 40.6195, "lo": -111.9788, "mi": 0.4,
         "addr": "7251 S Plaza Center Dr, West Jordan, UT", "hours": "Mo-Su 10:30-21:00", "phone": "8015551212",
         "website": "https://rumbi.com"},
         "others": [{"addr": "3812 W 5400 S, Taylorsville, UT", "la": 40.654, "lo": -111.98, "mi": 2.1},
                    {"addr": "9025 Redwood Rd, West Jordan, UT", "la": 40.588, "lo": -111.938, "mi": 3.9}]}


class App:
    """A phone-sized page running the app from a folder, with fake server answers."""

    def __init__(self, pw, browser, root, delays=None, motion=True):
        self.pw, self.browser, self.root = pw, browser, Path(root)
        self.delays = delays or {}
        self.motion = motion

    async def open(self, tour=False):
        self.ctx = await self.browser.new_context(
            viewport={"width": W, "height": H}, device_scale_factor=DPR, is_mobile=True, has_touch=True,
            geolocation={"latitude": HOME[0], "longitude": HOME[1]}, permissions=["geolocation"],
            service_workers="block", reduced_motion="no-preference" if self.motion else "reduce")
        await self.ctx.add_init_script(
            "try{localStorage.setItem('eo_uid','t1');localStorage.setItem('eo_onb','1');"
            + ("localStorage.setItem('eo_tour','1');" if tour else "") + "}catch(e){}")
        await self.ctx.route("**/*", self.route)
        self.page = await self.ctx.new_page()
        self.errors = []
        self.page.on("pageerror", lambda e: self.errors.append(str(e)))
        await self.page.goto(ORIGIN + "/index.html")
        await self.page.wait_for_timeout(1800)
        await self.page.add_script_tag(path=str(HERE / "probe.js"))
        return self.page

    async def route(self, r):
        u = r.request.url
        if "unpkg.com" in u and "leaflet" in u:
            return await r.fulfill(path=str(HERE / "vendor" / ("leaflet.css" if u.endswith(".css") else "leaflet.js")))
        if not u.startswith(ORIGIN):
            return await r.abort()
        path = u[len(ORIGIN):].split("?")[0]
        if path.startswith("/api/"):
            name = path[5:]
            d = self.delays.get(name, 0.05)
            if d:
                await asyncio.sleep(d)
            if name == "login":
                return await r.fulfill(json={"user": {"id": "t1", "email": "test@example.com", "name": "Test", "role": "owner"}, "accounts": True, "setup": True})
            if name == "state":
                return await r.fulfill(json={"configured": False})
            if name in ("places", "nearby"):
                return await r.fulfill(json={"items": [{"name": n, "addr": a, "la": la, "lo": lo, "mi": mi, "cuisine": "", "web": "", "hours": "Mo-Su 10:00-21:00"} for n, a, la, lo, mi in NEAR]})
            if name == "menus":
                return await r.fulfill(json={"nonut": {"rumbi island grill": {"date": "2026-12-01", "url": ""}}})
            if name == "place":
                return await r.fulfill(json=PLACE)
            if name in ("logo", "img", "tile"):
                return await r.fulfill(path=str(self.root / "icon-1024.png"))
            return await r.fulfill(status=404, json={})
        f = self.root / (path.lstrip("/") or "index.html")
        if f.is_file():
            return await r.fulfill(path=str(f))
        return await r.fulfill(status=404, body="")

    async def close(self):
        await self.ctx.close()


# ---------- detectors ----------

def analyse_trace(trace, scrolling=False, allow=()):
    """Frame-by-frame position/style trace -> problems."""
    frames = trace["frames"]
    probs = []
    if len(frames) < 3:
        return [("trace", "-", "too few frames recorded")]
    PROPS = ["corner TL", "corner TR", "corner BL", "corner BR", "shadow", "border top", "border bottom",
             "border left", "border color", "outline", "background", "text color", "font size",
             "font weight", "letter spacing", "opacity", "filter"]
    SHAPE = set(range(0, 10)) | {12, 13, 14}  # must never change on something that stays on screen
    seen = {}
    for k, f in enumerate(frames):
        for i, e in f["els"].items():
            seen.setdefault(i, []).append((k, e))
    for i, hist in seen.items():
        if len(hist) < 3:
            continue
        lab = hist[-1][1]["l"]
        if any(a in lab for a in allow) or lab.startswith(("html > body", "body > div#app")) and "#app" in lab.split(" > ")[-1]:
            continue
        # geometry
        for ax, name in ((0, "left"), (1, "top"), (2, "width"), (3, "height")):
            vals = []
            for k, e in hist:
                v = e["r"][ax]
                if scrolling and ax == 1 and not e["fx"]:
                    v += frames[k]["sy"]
                vals.append((k, v))
            # the step in which an element slides in from, or out through, the edge of the screen cannot be judged
            # (it is only seen on one side of the edge), so it is left out; every other step still counts
            edge = lambda e: e["r"][1] > H - 160 or e["r"][1] + e["r"][3] < 160 or e["r"][0] > W - 20 or e["r"][0] + e["r"][2] < 20
            trimmed = False
            if hist[-1][0] < len(frames) - 1 and edge(hist[-1][1]):
                vals, trimmed = vals[:-1], True
            if hist[0][0] > 0 and edge(hist[0][1]):
                vals, trimmed = vals[1:], True
            steps = [(vals[n][0], vals[n][1] - vals[n - 1][1]) for n in range(1, len(vals)) if vals[n][0] == vals[n - 1][0] + 1]
            moving = [d for _, d in steps if abs(d) > 0.3]
            if not moving or len(vals) < 2:
                continue
            if trimmed and all(frames[k]["anims"] > 0 or frames[k - 1]["anims"] > 0 for k, d in steps if abs(d) > 0.3):
                continue  # it only moved while a slide was running and then left the screen: it is going where the slide takes it
            total = vals[-1][1] - vals[0][1]
            biggest = max(moving, key=abs)
            # a jump: one frame moves it a lot while the rest barely move, or it moves when nothing is animating
            nonzero = sorted(abs(d) for d in moving)
            med = nonzero[len(nonzero) // 2]
            idle = [k for k, d in steps if abs(d) > 2 and frames[k]["anims"] == 0 and frames[k - 1]["anims"] == 0]
            if abs(biggest) > 6 and (len(moving) <= 2 or abs(biggest) > 4 * med):
                probs.append(("jump", lab, f"{name} changes by {biggest:+.1f}px in one frame (total {total:+.1f}px over {len(moving)} frames)"))
            elif idle and not scrolling:
                probs.append(("jump", lab, f"{name} changes by {max((d for _, d in steps if abs(d) > 2), key=abs):+.1f}px with no animation running (content loaded or snapped)"))
            # flutter: direction reverses
            signs = [1 if d > 0 else -1 for d in moving if abs(d) > 0.6]
            rev = sum(1 for n in range(1, len(signs)) if signs[n] != signs[n - 1])
            if rev >= 1 and len(signs) > 3 and not scrolling:
                probs.append(("flutter", lab, f"{name} moves back and forth ({rev} reversals)"))
        # styles
        for p in range(len(PROPS)):
            vals = [e["s"][p] for _, e in hist]
            uniq = []
            for v in vals:
                if not uniq or uniq[-1] != v:
                    uniq.append(v)
            if len(uniq) < 2 or all(close_color(uniq[0], u) for u in uniq[1:]):
                continue
            # changed while the element itself was invisible (a logo settling before it fades in): nothing to see
            ch = [n for n in range(1, len(vals)) if vals[n] != vals[n - 1]]
            if p != 15 and ch and all(hist[n - 1][1]["s"][15] in ("0", "0.0") for n in ch):
                continue
            # a color that passes through many in-between values is a cross-fade, which is what we want
            if PROPS[p] in ("border color", "background", "text color", "shadow") and len(uniq) >= 5:
                continue
            if PROPS[p] in ("border color", "background", "text color") and len(uniq) >= 3 and len({",".join(re.findall(r"[\d.]+", u)[:3]) for u in uniq}) == 1:
                continue  # same color, only its see-through amount changes: a fade
            if p in SHAPE:
                probs.append(("style", lab, f"{PROPS[p]} changes during the motion: {uniq[0]} -> {uniq[-1]}" + (f" ({len(uniq)} values)" if len(uniq) > 2 else "")))
            else:
                back = len(uniq) > 2 and uniq[0] in uniq[2:]
                if back:
                    probs.append(("flutter", lab, f"{PROPS[p]} changes and changes back: {' -> '.join(uniq[:4])}"))
                elif len(uniq) == 2:
                    probs.append(("style", lab, f"{PROPS[p]} snaps from {uniq[0]} to {uniq[1]} in one frame"))
    for s in trace.get("shifts", []):
        if s["v"] > 0.002:
            probs.append(("jump", ", ".join(s["src"]) or "?", f"browser reported a layout shift (score {s['v']:.3f})"))
    # top strip
    strip = [f["strip"] for f in frames if f.get("strip")]
    if strip:
        names = ["background", "shadow", "blur", "opacity", "height"]
        for p in range(len(names)):
            uniq = []
            for v in (s[p] for s in strip):
                if not uniq or uniq[-1] != v:
                    uniq.append(v)
            if len(uniq) == 2 and not close_color(uniq[0], uniq[1]):
                probs.append(("style", "top strip (behind the clock)", f"{names[p]} snaps from {uniq[0]} to {uniq[1]}"))
            elif len(uniq) > 2 and uniq[0] in uniq[2:]:
                probs.append(("flutter", "top strip (behind the clock)", f"{names[p]} flickers: {' -> '.join(uniq[:4])}"))
    return dedup(probs)


# The restaurant card opens as ONE rounded card (the panel slides out from behind the header), and at the last
# frame hands over to the normal header + panel pair that join in a straight line. Measured one element at a
# time that looks like corners, a top edge and a height changing, so those readings are judged by what is
# actually painted instead: film the open and close at 1/20 speed and require that the picture does not pop
# at the hand-over (every pixel of the card compared with the frame before).
HANDOFF = ("div#inf-b.infb", "div#app > div.hrow")
_HANDOFF = {}


async def handoff_check(pw, br, root):
    """Returns a list of problems; the same answer is reused by every scenario in one run."""
    if "r" in _HANDOFF:
        return _HANDOFF["r"]
    import numpy as np
    probs = []
    app = App(pw, br, root)
    page = await app.open()
    await open_restaurant(page)
    await page.wait_for_timeout(1500)
    cdp = await page.context.new_cdp_session(page)
    await cdp.send("Animation.enable")
    clip = {"x": 0, "y": 40, "width": W, "height": 520}
    for what in ("open", "close"):
        await cdp.send("Animation.setPlaybackRate", {"playbackRate": 0.05})
        shots = []
        task = asyncio.ensure_future(page.click("#inf-t"))
        end = time.time() + 0.5 / 0.05 + 0.5
        while time.time() < end:
            shots.append(np.asarray(Image.open(io.BytesIO(await page.screenshot(clip=clip))).convert("RGB")).astype(int))
        await task
        await cdp.send("Animation.setPlaybackRate", {"playbackRate": 1})
        await page.wait_for_timeout(700)
        shots.append(np.asarray(Image.open(io.BytesIO(await page.screenshot(clip=clip))).convert("RGB")).astype(int))
        d = [int(np.abs(shots[i] - shots[i - 1]).sum() // 255) for i in range(1, len(shots))]
        live = [i for i, v in enumerate(d) if v > 0]
        if len(live) < 5:
            probs.append(("handoff", f"Card {what}", "could not film the card moving"))
            continue
        # an ease-out slide changes less and less each step; a step far bigger than the three before it is a pop
        for n in range(3, len(live)):
            i = live[n]
            prev = max(d[live[n - 1]], d[live[n - 2]], d[live[n - 3]])
            if d[i] > 1500 and d[i] > 3 * prev:
                probs.append(("handoff", f"Card {what}", f"the picture pops by {d[i]} pixels in one step (the sliding card hands over to the header and panel, or something changes on top of it)"))
                break
    await cdp.detach()
    await app.close()
    _HANDOFF["r"] = probs
    return probs


def drop_handoff(probs, probs_handoff):
    """The element-by-element readings for the card pair are replaced by the picture check when it passes."""
    if probs_handoff:
        return probs
    return [p for p in probs if not any(p[1].endswith(h) or (h in p[1]) for h in HANDOFF)]


def close_color(a, b, tol=3):
    """Same color give or take rounding (232 vs 231)."""
    import re as _re
    na, nb = _re.findall(r"[\d.]+", a), _re.findall(r"[\d.]+", b)
    if len(na) != len(nb) or not na or _re.sub(r"[\d.]+", "", a) != _re.sub(r"[\d.]+", "", b):
        return False
    return all(abs(float(x) - float(y)) <= tol for x, y in zip(na, nb))


def dedup(probs):
    out, seen = [], set()
    for p in probs:
        k = (p[0], p[1], p[2].split(":")[0][:40])
        if k not in seen:
            seen.add(k)
            out.append(p)
    return out


def flash_check(shots, tile=32, thresh=40, slide=48, min_tiles=12):
    """Frames from a transition, start to end. Flags any area that shows something in neither the start
    nor the end screen (a flash), tile by tile. A blend of the start and end screens (cross-fade), even with
    either one slid up to `slide` device px (a sheet sliding in), is allowed."""
    A0, B0 = shots[0].convert("L"), shots[-1].convert("L")
    w, h = A0.size
    def shifted(im, dy):
        out = Image.new("L", im.size, 0)
        out.paste(im, (0, dy))
        return out
    offs = sorted({0, slide // 2, slide, -slide // 2, -slide})
    As = [shifted(A0, d) for d in offs]
    Bs = [shifted(B0, d) for d in offs]
    worst = []
    for k, f in enumerate(shots[1:-1], 1):
        g = f.convert("L")
        dA = [ImageChops.difference(g, x) for x in As]
        dB = [ImageChops.difference(g, x) for x in Bs]
        for y in range(0, h - tile + 1, tile):
            for x in range(0, w - tile + 1, tile):
                box = (x, y, x + tile, y + tile)
                best = None
                for i in range(len(offs)):
                    for j in range(len(offs)):
                        n = ImageStat.Stat(ImageChops.darker(dA[i].crop(box), dB[j].crop(box))).mean[0]
                        if n <= thresh:
                            best = 0
                            break
                        ab = ImageStat.Stat(ImageChops.difference(As[i].crop(box), Bs[j].crop(box))).mean[0]
                        if n <= 0.6 * ab + 10:
                            best = 0
                            break
                        best = n if best is None else min(best, n)
                    if best == 0:
                        break
                if best:
                    worst.append((k, best, box))
    by = {}
    for k, n, b in worst:
        by.setdefault(k, []).append(b)
    by = {k: v for k, v in by.items() if len(v) >= min_tiles}  # a few tiles = overlapping text mid-fade, not a flash
    if not by:
        return [], []
    frames = sorted(by)
    big = max(by.items(), key=lambda kv: len(kv[1]))
    ys = [b[1] for b in big[1]]
    msg = (f"{len(frames)} of {len(shots) - 2} in-between frames show content that is in neither the start nor the end screen "
           f"(worst frame {big[0]}: {len(big[1])} tiles, screen y {min(ys) // DPR}-{(max(ys) + tile) // DPR}px)")
    return [("flash", "transition", msg)], frames


def sheet(shots, mark, path, cols=8, width=150):
    if not shots:
        return
    w = width
    h = int(shots[0].height * w / shots[0].width)
    rows = (len(shots) + cols - 1) // cols
    S = Image.new("RGB", (cols * w, rows * h), "white")
    d = ImageDraw.Draw(S)
    for n, im in enumerate(shots):
        x, y = (n % cols) * w, (n // cols) * h
        S.paste(im.convert("RGB").resize((w, h)), (x, y))
        if n in mark:
            d.rectangle([x, y, x + w - 1, y + h - 1], outline="red", width=4)
        d.text((x + 4, y + h - 14), str(n), fill="blue")
    S.save(path)


# ---------- recording helpers ----------

async def traced(page, action, ms=900, scrolling=False, allow=()):
    await page.evaluate("__ui.start()")
    await page.wait_for_timeout(120)
    await action()
    await page.wait_for_timeout(ms)
    t = await page.evaluate("__ui.stop()")
    return analyse_trace(t, scrolling, allow)


async def filmed(page, action, ms=700, rate=0.1, every=0):
    """Slow every CSS/JS animation down by `rate` and screenshot continuously through the transition."""
    cdp = await page.context.new_cdp_session(page)
    await cdp.send("Animation.enable")
    await cdp.send("Animation.setPlaybackRate", {"playbackRate": rate})
    shots = [Image.open(io.BytesIO(await page.screenshot()))]
    task = asyncio.ensure_future(action())
    end = time.time() + ms / 1000 / rate
    while time.time() < end:
        shots.append(Image.open(io.BytesIO(await page.screenshot())))
        if every:
            await page.wait_for_timeout(every)
    await task
    await cdp.send("Animation.setPlaybackRate", {"playbackRate": 1})
    await page.wait_for_timeout(600)
    shots.append(Image.open(io.BytesIO(await page.screenshot())))
    return shots


async def open_restaurant(page, name="Rumbi Island Grill"):
    await page.evaluate("""n=>{const k=Object.keys(R).find(k=>R[k].n===n);st.tab='rest';st.view=k;render()}""", name)
    await page.wait_for_timeout(900)


# ---------- scenarios ----------

async def sc_tour(pw, br, root, out):
    """Tour 'Set Up My Goals' -> goals wizard -> close -> back to the tour."""
    app = App(pw, br, root)
    page = await app.open()
    await page.evaluate("onbShow(1)")
    await page.wait_for_timeout(500)
    probs = []
    if not await page.query_selector("#tu-g"):
        await app.close()
        return [("setup", "tour", "Set Up My Goals button not found")]
    shots = await filmed(page, lambda: page.click("#tu-g"), ms=600)
    p, marks = flash_check(shots)
    sheet(shots, set(marks), out / "tour_open.png")
    probs += [(k, "Tour -> Set Up My Goals: " + e, m) for k, e, m in p]
    if await page.query_selector("#wz-x"):
        shots = await filmed(page, lambda: page.click("#wz-x"), ms=700)
        p, marks = flash_check(shots)
        sheet(shots, set(marks), out / "tour_back.png")
        probs += [(k, "Goals wizard close -> tour: " + e, m) for k, e, m in p]
    await app.close()
    return probs


async def sc_card(pw, br, root, out):
    """Restaurant card: expand and collapse, frame by frame and on film."""
    app = App(pw, br, root)
    page = await app.open()
    await open_restaurant(page)
    await page.wait_for_timeout(1500)
    probs = []
    allow = (".chv",)  # the arrow is meant to turn
    for what in ("expand", "collapse"):
        probs += [(k, f"Card {what}: " + e, m) for k, e, m in await traced(page, lambda: page.click("#inf-t"), 900, allow=allow)]
        await page.wait_for_timeout(400)
    ho = await handoff_check(pw, br, root)
    probs = drop_handoff(probs, ho) + ho
    for what in ("expand", "collapse"):  # film for review only (whole sections slide, so no flash scoring)
        shots = await filmed(page, lambda: page.click("#inf-t"), ms=500)
        sheet(shots, set(), out / f"card_{what}.png")
    await app.close()
    return probs


async def sc_load(pw, br, root, out):
    """Data arriving late must not resize or move what is already on screen."""
    probs = []
    app = App(pw, br, root, delays={"place": 1.6, "places": 1.2, "nearby": 1.2, "logo": 0.9})
    page = await app.open()
    # restaurant card opened before its details arrive
    await page.evaluate("""n=>{const k=Object.keys(R).find(k=>R[k].n===n);st.tab='rest';st.view=k;render()}""", "Rumbi Island Grill")
    await page.wait_for_timeout(150)
    async def tap():
        await page.click("#inf-t")
    probs += [(k, "Card details loading: " + e, m) for k, e, m in await traced(page, tap, 3000, allow=(".chv",))]
    probs = drop_handoff(probs, await handoff_check(pw, br, root))
    await app.close()
    # nearby list with slow data
    app = App(pw, br, root, delays={"places": 1.2, "nearby": 1.2, "logo": 0.9})
    page = await app.open()
    async def nothing():
        await page.evaluate("st.near=null;st.tab='rest';st.view=null;render()")
    probs += [(k, "Nearby list loading: " + e, m) for k, e, m in await traced(page, nothing, 3000)]
    await app.close()
    return probs


async def sc_scroll(pw, br, root, out):
    app = App(pw, br, root)
    page = await app.open()
    await page.wait_for_timeout(1500)
    async def scroll():
        for _ in range(30):
            await page.mouse.wheel(0, 8)
            await page.wait_for_timeout(16)
    probs = [(k, "Scrolling Nearby: " + e, m) for k, e, m in await traced(page, scroll, 600, scrolling=True)]
    await app.close()
    return probs


async def sc_audit(pw, br, root, out):
    probs = []
    app = App(pw, br, root)
    page = await app.open()
    # the little (i) tip opens beside the title in the colored header and never covers what is below it
    await page.evaluate("st.tab='find';st.view=null;render()")
    await page.evaluate("scrollTo(0,0)")
    await page.wait_for_timeout(1200)
    await page.click(".hii")
    await page.wait_for_timeout(500)
    tp = await page.evaluate("""()=>{const p=document.getElementById('hpop'),h=document.querySelector('#app>h1:first-child+.sub'),b=document.querySelector('.hii');if(!p||!h||!b)return null;
      const r=p.getBoundingClientRect(),hb=h.getBoundingClientRect(),bb=b.getBoundingClientRect();return{l:r.left,r:r.right,t:r.top,b:r.bottom,hb:hb.bottom,bl:bb.right,bc:(bb.top+bb.bottom)/2,w:innerWidth}}""")
    if tp:
        if abs((tp["t"] + tp["b"]) / 2 - tp["bc"]) > 1.5:
            probs.append(("tip", "Search (i) tip", f"the tip's middle is {abs((tp['t'] + tp['b']) / 2 - tp['bc']):.1f}px away from the title and (i) button's middle; they must line up"))
    await page.click(".hii")
    await page.wait_for_timeout(500)
    if await page.query_selector("#hpop"):
        probs.append(("tip", "Search (i) tip", "tapping the (i) again must close the tip"))
    await page.click(".hii")
    await page.wait_for_timeout(15600)
    if await page.query_selector("#hpop"):
        probs.append(("tip", "Search (i) tip", "the tip must close by itself after 15 seconds"))
    await page.click(".hii")
    await page.wait_for_timeout(500)
    if not tp:
        probs.append(("tip", "Search (i) tip", "the tip did not open"))
    else:
        if tp["b"] > tp["hb"] + 0.5:
            probs.append(("tip", "Search (i) tip", f"the tip hangs {tp['b'] - tp['hb']:.0f}px below the colored header, over the content"))
        if tp["l"] < tp["bl"]:
            probs.append(("tip", "Search (i) tip", "the tip sits on top of its own (i) button instead of beside it"))
        if tp["t"] < 20:
            probs.append(("tip", "Search (i) tip", f"the tip starts {tp['t']:.0f}px from the top; it must stay 20px or more clear of the status-bar blur"))
        if tp["r"] > tp["w"] - 8:
            probs.append(("tip", "Search (i) tip", "the tip runs off the right edge"))
    await page.screenshot(path=str(out / "screen_Tip.png"))
    await page.mouse.click(5, 700)
    await page.wait_for_timeout(400)
    screens = [
        ("Nearby", "st.tab='rest';st.view=null;render()"),
        ("Restaurant", "(()=>{const k=Object.keys(R).find(k=>R[k].n==='Rumbi Island Grill');st.tab='rest';st.view=k;render()})()"),
        ("Nearby (Favorites and Menus pressed)", "st.tab='rest';st.view=null;st.favOnly=true;st.menuOnly=true;render()"),
        ("Favorites", "st.tab='fav';st.view=null;render()"),
        ("Search", "st.tab='find';st.view=null;render()"),
        ("Profile", "st.tab='me';st.view=null;render()"),
        # pop-up messages: every word capitalized, whatever text the code passes in
        ("Pop-up message", "toast('added 40 food photos to your menu. check the numbers: protein 1–500 g')"),
    ]
    for name, js in screens:
        try:
            await page.evaluate(js)
        except Exception as e:
            probs.append(("setup", name, str(e)[:120]))
            continue
        await page.wait_for_timeout(1500)
        await page.screenshot(path=str(out / f"screen_{name}.png"))
        if name.startswith("Nearby (Favorites"):  # a pressed toggle must be unmistakable at a glance
            info = await page.evaluate("""()=>['#fo','#mo'].map(q=>{const b=document.querySelector(q);if(!b)return{q,missing:1};
              const lum=c=>{const m=c.match(/[\\d.]+/g).map(Number);return(0.2126*m[0]+0.7152*m[1]+0.0722*m[2])/255};
              const on=getComputedStyle(b),a=lum(on.backgroundColor),f=lum(on.color),mark=getComputedStyle(b,'::before').content;
              b.classList.remove('on');const off=lum(getComputedStyle(b).backgroundColor);b.classList.add('on');
              return{q,pressed:b.getAttribute('aria-pressed'),bgGap:Math.abs(a-off),textGap:Math.abs(a-f),mark}})""")
            for i in info:
                if i.get("missing"):
                    probs.append(("pressed", name, f"{i['q']} is not on screen"))
                    continue
                if i["pressed"] != "true":
                    probs.append(("pressed", i["q"], "a pressed toggle must say aria-pressed=true"))
                if i["bgGap"] < 0.3:
                    probs.append(("pressed", i["q"], f"pressed and unpressed look too alike (brightness gap {i['bgGap']:.2f}, needs 0.30)"))
                if i["textGap"] < 0.5:
                    probs.append(("pressed", i["q"], "pressed label is hard to read against its fill"))
                if "✓" not in i["mark"]:
                    probs.append(("pressed", i["q"], "a pressed toggle must show a check mark, not only a color"))
        for o in await page.evaluate("__ui.audit()"):
            probs.append(("audit:" + o["kind"], f"{name}: {o['el']}", o["msg"]))
        if name == "Restaurant":
            await page.click("#inf-t")
            await page.wait_for_timeout(1500)
            await page.screenshot(path=str(out / "screen_Restaurant_open.png"))
            for o in await page.evaluate("__ui.audit()"):
                probs.append(("audit:" + o["kind"], f"Restaurant (card open): {o['el']}", o["msg"]))
    # pop-ups and sub-screens
    # Profile order and the two separate startup flows
    await page.evaluate("st.tab='me';st.view=null;render()")
    await page.wait_for_timeout(600)
    pr = await page.evaluate("""()=>{const y=q=>{const e=document.querySelector(q);return e?e.getBoundingClientRect().top:null};
      return{acct:y('#acct'),goals:y('#drb'),tour:y('#tour-go'),label:(document.querySelector('#tour-go small')||{}).textContent}}""")
    if None in (pr["acct"], pr["goals"], pr["tour"]) or not (pr["acct"] < pr["goals"] < pr["tour"]):
        probs.append(("profile", "Profile", f"order must be Account, Macro Goals, Replay The Tour (tops {pr})"))
    if pr["label"] != "Replay The Quick Tour":
        probs.append(("profile", "Profile", f"tour row says {pr['label']!r}, want 'Replay The Quick Tour'"))
    await page.click("#tour-go")
    await page.wait_for_timeout(500)
    seen = []
    for _ in range(12):
        seen.append(await page.evaluate("(document.querySelector('#onb h1')||{}).textContent||''"))
        if await page.query_selector("#tu-g"):
            probs.append(("profile", "Replay The Quick Tour", "replay shows the goals step; it must be the tour only"))
            break
        if not await page.query_selector("#tu-n"):
            break
        await page.click("#tu-n")
        await page.wait_for_timeout(250)
    if "Set Your Goals" in seen:
        probs.append(("profile", "Replay The Quick Tour", "'Set Your Goals' card appeared in the replay"))
    if len(seen) < 5:
        probs.append(("profile", "Replay The Quick Tour", f"replay ended early: {seen}"))
    await page.evaluate("document.querySelector('#onb')&&document.querySelector('#onb').remove();document.body.style.overflow=''")
    await page.click("#dr-go")
    await page.wait_for_timeout(600)
    if await page.query_selector("#onb"):
        probs.append(("profile", "Change Macro Goals", "the tour opened; only the goals wizard should"))
    if not await page.query_selector("#sheet.wiz"):
        probs.append(("profile", "Change Macro Goals", "the goals wizard did not open"))
    await page.evaluate("shClose&&shClose()")
    # floating buttons on a restaurant page: Back, Back To Top, Search and nothing else; Back To Top really goes to the top
    await page.evaluate("(()=>{const k=Object.keys(R).find(k=>R[k].n==='Rumbi Island Grill');st.tab='rest';st.view=k;render()})()")
    await page.wait_for_timeout(1500)
    jb = await page.evaluate("[...document.querySelectorAll('#jbar button')].filter(b=>!b.hidden).map(b=>b.textContent.trim()||b.getAttribute('aria-label'))")
    if jb != ["Back", "Back To Top", "Search"]:
        probs.append(("jump-bar", "Restaurant page buttons", f"expected Back, Back To Top, Search; found {jb}"))
    else:
        await page.evaluate("window.scrollTo(0,900);document.body.scrollTop=900;document.scrollingElement.scrollTop=900")
        await page.wait_for_timeout(500)
        await page.click("#jbar [data-j=tp]")
        await page.wait_for_timeout(1300)
        yy = await page.evaluate("Math.max(scrollY,document.body.scrollTop,document.scrollingElement.scrollTop)")
        if yy > 4:
            probs.append(("jump-bar", "Back To Top", f"still {yy:.0f}px down after tapping Back To Top"))
    # Restaurant info panel: Nutrition and Location sit in two matching boxes, each with its own centered button
    await page.evaluate("(()=>{const k=Object.keys(R).find(k=>R[k].n==='Rumbi Island Grill');st.tab='rest';st.view=k;render()})()")
    await page.wait_for_timeout(1200)
    await page.click("#inf-t")
    await page.wait_for_timeout(1200)
    await page.evaluate("document.querySelector('.srcd').open=true")
    await page.wait_for_timeout(900)
    await page.screenshot(path=str(out / "screen_Info_panel.png"))
    ib = await page.evaluate("""()=>{const bb=e=>{if(!e)return null;const r=e.getBoundingClientRect();return[r.left,r.right,r.top,r.bottom]};
      const bx=[...document.querySelectorAll('#inf-b .srcs')].map(bb),btn=[...document.querySelectorAll('#inf-b .srcs a, #inf-b .srcs button')].map(e=>({b:bb(e),t:e.textContent.trim()}));
      return{bx,btn,hdr:[...document.querySelectorAll('#inf-b .srch')].map(e=>e.textContent)}}""")
    if len(ib["bx"]) < 1 or len(ib["hdr"]) != len(ib["bx"]):
        probs.append(("info", "Info panel", f"expected a headed box per section, got {ib['hdr']}"))
    for i in range(1, len(ib["bx"])):
        a, b = ib["bx"][0], ib["bx"][i]
        if abs(a[0] - b[0]) > 0.5 or abs(a[1] - b[1]) > 0.5:
            probs.append(("info", "Info panel", "the sections are not the same width and left edge"))
        if not (b[2] - a[3] > 4):
            probs.append(("info", "Info panel", "the sections touch or overlap"))
    for q in ib["btn"]:
        for bxx in ib["bx"]:
            if bxx[2] <= q["b"][2] <= bxx[3]:
                l, rr = q["b"][0] - bxx[0], bxx[1] - q["b"][1]
                if abs(l - rr) > 1.5 or l < 8:
                    probs.append(("info", q["t"], f"button is not centered in its box ({l:.1f} vs {rr:.1f})"))
    for o in await page.evaluate("__ui.audit()"):
        probs.append(("audit:" + o["kind"], f"Info panel: {o['el']}", o["msg"]))
    await page.click("#inf-t")
    await page.wait_for_timeout(800)
    # an online search that finds nothing offers to mark the restaurant right there
    await page.evaluate("""()=>{SH.name='Rumbi Island Grill';SH.busy=false;SH.note='';shOpen('search');st.rev={name:'Rumbi Island Grill',mode:'search',items:[],notes:['No items with calories and protein were found.'],source:null,guide:''};shDraw()}""")
    await page.wait_for_timeout(500)
    await page.screenshot(path=str(out / "screen_Search_empty.png"))
    if not await page.query_selector("#rv-nn"):
        probs.append(("search-empty", "Online search found nothing", "no 'Mark As No Menu Published' button"))
    else:
        for o in await page.evaluate("__ui.audit()"):
            probs.append(("audit:" + o["kind"], f"Empty search: {o['el']}", o["msg"]))
        await page.click("#rv-nn")
        await page.wait_for_timeout(700)
        if await page.query_selector("#sheet"):
            probs.append(("search-empty", "Mark As No Menu Published", "the sheet stayed open after marking"))
        tt = await page.evaluate("(document.querySelector('.toast')||{}).textContent||''")
        if "no menu published" not in tt.lower():
            probs.append(("search-empty", "Mark As No Menu Published", f"no confirmation pop-up (saw {tt!r})"))
    async def audit_here(name):
        await page.wait_for_timeout(700)
        await page.screenshot(path=str(out / f"screen_{name.replace(' ', '_')}.png"))
        for o in await page.evaluate("__ui.audit()"):
            probs.append(("audit:" + o["kind"], f"{name}: {o['el']}", o["msg"]))
    await page.evaluate("st.tab='fav';st.view=null;render()")
    await page.wait_for_timeout(600)
    for b in await page.query_selector_all("#app button"):
        t = (await b.inner_text()).strip()
        if t in ("Foods", "Restaurants", "Meals", "Added"):
            try:
                await b.click()
                await audit_here(f"Favorites {t}")
            except Exception:
                pass
    try:
        await page.evaluate("drWiz()")
        for n in range(1, 7):
            await audit_here(f"Goals wizard step {n}")
            nx = await page.query_selector("#wz-n2") or await page.query_selector("#sheet button.pri")
            if not nx:
                break
            await nx.click()
        await page.evaluate("shClose()")
    except Exception as e:
        probs.append(("setup", "Goals wizard", str(e)[:120]))
    for i in range(7):
        try:
            await page.evaluate(f"document.querySelector('#onb')&&document.querySelector('#onb').remove();onbShow({i})")
            await audit_here(f"Tour card {i + 1}")
        except Exception:
            break
    await page.evaluate("document.querySelector('#onb')&&document.querySelector('#onb').remove()")
    if app.errors:
        probs += [("script-error", "page", e[:160]) for e in app.errors]
    await app.close()
    return probs


# ---------- capital letters: every word in a button or header ----------
# Scans index.html for button labels, headers, empty-state titles and buttons, and pop-up (mDlg)
# titles and buttons, and lists any word that starts lowercase. Units (g, mi, cal, oz), numbers and
# text inside ${...} are ignored; descriptions inside a button (<span>, <small>) are not labels.

UNITS = {"g", "mi", "cal", "oz", "kg", "lb", "km", "x", "min", "am", "pm"}


def code_labels(t):
    """Quoted labels inside ${...} (e.g. ${busy?"Saving":"Save changes"}) are labels too."""
    out = []
    for m in re.finditer(r"\$\{((?:[^{}]|\{[^{}]*\})*)\}", t):
        for q in re.finditer(r'"([^"<>=#]{2,60})"', m.group(1)):
            v = q.group(1)
            if re.search(r"[A-Z]", v[:1]) and " " in v.strip() or (v[:1].isupper() and len(v) > 2):
                out.append(v)
    return out


def words_bad(t):
    inner = code_labels(t)
    t = re.sub(r"'\+[^']*?\+'", " ", t)                         # 'text'+code+'text'
    t = re.sub(r"\$\{(?:[^{}]|\{[^{}]*\})*\}", " ", t)          # template values
    t = re.sub(r"<svg.*?</svg>", " ", t, flags=re.S)
    t = re.sub(r"<(span|small|i)\b[^>]*>.*?</\1>", " ", t, flags=re.S)  # descriptions / icons inside the label
    t = html.unescape(re.sub(r"<[^>]+>", " ", t))
    bad = []
    t = " ".join([t] + inner)
    t = re.sub(r"['’]s\b", "", t)  # possessive 's
    for w in re.split(r"[\s/]+", t):
        w = w.strip(".,:;!?()\"“”‘’'›‹…·–—-+&×✕✓♡♥")
        if not w or not w[0].isalpha() or not w.isascii():
            continue
        if any(c.isdigit() for c in w) or w in UNITS:
            continue
        if w[0].islower():
            bad.append(w)
    return bad


def args(call):
    """Split the top-level string arguments of a JS call."""
    out, i = [], 0
    for m in re.finditer(r'"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`', call):
        out.append(m.group(1) if m.group(1) is not None else m.group(2))
    return out


def scan_labels(s):
    found = []
    def add(pos, kind, text):
        b = words_bad(text)
        if b:
            line = s.count("\n", 0, pos) + 1
            found.append((line, kind, re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", text))).strip()[:80], b))
    for m in re.finditer(r"<button\b[^>]*>(.*?)</button>", s, re.S):
        if len(m.group(1)) < 400:
            add(m.start(), "button", m.group(1))
    for m in re.finditer(r"<h([1-4])\b[^>]*>(.*?)</h\1>", s, re.S):
        if len(m.group(2)) < 400:
            add(m.start(), "header", m.group(2))
    for m in re.finditer(r'class="shh"><b>([^<]{1,60})</b>', s):
        add(m.start(), "header", m.group(1))
    for m in re.finditer(r"feH\(([^()]*(?:\([^()]*\)[^()]*)*)\)", s):
        a = args(m.group(1))
        if len(a) >= 4:
            add(m.start(), "empty-state title", a[3])
        if len(a) >= 6:
            add(m.start(), "empty-state button", a[5])
    for m in re.finditer(r"mDlg\(", s):
        seg = s[m.end():m.end() + 1500]
        parts, depth, cur, q = [], 0, "", None
        for ch in seg:
            if q:
                cur += ch
                if ch == q:
                    q = None
                continue
            if ch in "\"'`":
                q = ch
            elif ch in "([{":
                depth += 1
            elif ch in ")]}":
                if depth == 0:
                    break
                depth -= 1
            elif ch == "," and depth == 0:
                parts.append(cur)
                cur = ""
                continue
            cur += ch
        parts.append(cur)
        lit = lambda x: " ".join(re.findall(r'"((?:[^"\\]|\\.)*)"', x))
        if parts:
            add(m.start(), "pop-up title", lit(parts[0]))
        if len(parts) >= 3:
            add(m.start(), "pop-up button", lit(parts[2]))
        if len(parts) >= 5:
            add(m.start(), "pop-up button", lit(parts[4]))
    for m in re.finditer(r'(?:\.pri|\.addb|button)[^;]{0,60}\.textContent=("([^"]{2,40})"|`([^`]{2,40})`)', s):
        add(m.start(), "button (set by script)", m.group(2) or m.group(3))
    return found


async def sc_labels(pw, br, root, out):
    found = scan_labels((Path(root) / "index.html").read_text(encoding="utf-8"))
    return [("lowercase", f"line {ln}: {kind}", f'"{text}" -> {", ".join(bad)}') for ln, kind, text, bad in found]


# ---------- the "Your Rules" setup wizard ----------
# Clicks through every screen (all four macros, every direction/measure choice, the Sort Foods By and
# review screens, the no-limits path, bad numbers, Edit, Save, reopening) and checks, on each screen:
# nothing scrolls sideways or is cut off, same-kind cards have equal heights, the heading, Back and Next
# sit in the same place on every screen, the "Your Rule" sentence matches the number in the box, toasts
# stay on one line, and the saved rules and daily goals are exactly what was entered.
WZ_MEASURE = """()=>{const sh=document.querySelector('#sheet .sh');if(!sh)return null;const q=s=>sh.querySelector(s);
const bb=e=>{if(!e)return null;const r=e.getBoundingClientRect();return[r.left,r.top,r.width,r.height]};
const sc=q('div[style*="overflow:auto"]');const clip=[];
sh.querySelectorAll('b,small,h2,.wzsub,.wzu,.wzsg,#wz-rule,span,em,button').forEach(e=>{if(getComputedStyle(e).display!=='inline'&&e.clientWidth>0&&e.scrollWidth>e.clientWidth+1)clip.push((e.textContent||'').trim().slice(0,40))});
const inp=q('#wz-in'),rule=q('#wz-rule'),t=document.querySelector('.toast');
return{title:(q('.wzt')||{}).textContent||'',kick:bb(q('.wzk')),h2:bb(q('.wzt')),cards:[...sh.querySelectorAll('.wzg>*')].map(bb),back:bb(q('#wz-b')),next:bb(q('#wz-n2')),
 scroll:sc?sc.scrollHeight-sc.clientHeight:0,hover:Math.max(document.documentElement.scrollWidth-innerWidth,sh.scrollWidth-sh.clientWidth),clip,
 input:inp?{v:inp.value,over:inp.scrollWidth-inp.clientWidth,box:bb(inp)}:null,rule:rule?rule.textContent.replace(/\\s+/g,' ').trim():null,
 sugg:[...sh.querySelectorAll('.wzsg')].map(e=>e.textContent),toast:t?{lines:(()=>{const r=document.createRange();r.selectNodeContents(t);return new Set([...r.getClientRects()].map(x=>Math.round(x.top))).size})(),text:t.textContent,r:bb(t)}:null,
 rulebox:bb(q('.wzr')),rulelines:rule?(()=>{const w=document.createTreeWalker(rule,NodeFilter.SHOW_TEXT),t=new Set();let n;while(n=w.nextNode()){if(!n.textContent.replace(/[\\s\\u00a0]/g,''))continue;const r=document.createRange();r.selectNodeContents(n);[...r.getClientRects()].forEach(x=>t.add(Math.round(x.top/4)))}return t.size})():0,step:(q('.shh .mu')||{}).textContent||''}}"""


async def sc_wizard(pw, br, root, out):
    probs = []
    app = App(pw, br, root)
    pg = await app.open()
    seen = []

    async def snap(tag):
        await pg.wait_for_timeout(120)
        m = await pg.evaluate(WZ_MEASURE)
        await pg.screenshot(path=str(out / f"wizard_{len(seen) + 1:02d}_{tag.replace(':', '_')}.png"))
        if m is None:
            probs.append(("missing", tag, "the wizard is not on screen"))
            m = {"title": "", "cards": [], "clip": [], "scroll": 0, "hover": 0, "input": None, "rule": None, "toast": None, "kick": None, "h2": None, "back": None, "next": None, "sugg": [], "rulebox": None, "step": ""}
        m["tag"] = tag
        seen.append(m)
        return m

    async def click(sel):
        await pg.click(sel, timeout=4000)
        await pg.wait_for_timeout(70)

    async def nxt(v=None):
        if v is not None:
            await pg.fill("#wz-in", str(v))
        await click("#wz-n2")

    async def toast_ok(tag):  # a message that appears must be on one line and clear of the Next button
        await pg.wait_for_timeout(150)
        t = (await pg.evaluate(WZ_MEASURE))
        if t and t["toast"]:
            if t["toast"]["lines"] > 1:
                probs.append(("wrap", tag, f'toast "{t["toast"]["text"]}" wraps onto {t["toast"]["lines"]} lines'))
            if t["next"] and t["toast"]["r"][1] + t["toast"]["r"][3] > t["next"][1]:
                probs.append(("overlap", tag, "toast covers the Back/Next buttons"))
        else:
            probs.append(("toast", tag, "expected a message but none showed"))

    try:
        await pg.evaluate("drWiz()")
        await pg.wait_for_timeout(300)
        await snap("pick-none")
        for k in ("c", "p", "cb", "f"):
            await click(f'[data-wp="{k}"]')
        await snap("pick-all")
        await nxt()
        # calories: per meal + per day
        await snap("c-how"); await click('[data-wpt="g"]'); await click('[data-wpt="day"]'); await snap("c-how-checked"); await nxt()
        await snap("c-day-empty"); await nxt(); await toast_ok("c-day-empty")
        await pg.fill("#wz-in", "2200"); await snap("c-day"); await nxt()
        await snap("c-gd"); await click('[data-wd="l"]'); await nxt()
        await snap("c-gn")
        await pg.fill("#wz-in", "700"); await snap("c-gn-typed"); await nxt()
        # protein: grams per meal + ratio per 100 calories
        await snap("p-how"); await click('[data-wpt="g"]'); await click('[data-wpt="r"]'); await snap("p-how-checked"); await nxt()
        await snap("p-gd"); await nxt(); await snap("p-gn-empty"); await nxt(); await toast_ok("p-gn-empty"); await pg.fill("#wz-in", "40"); await snap("p-gn"); await nxt()
        await snap("p-rd"); await nxt(); await snap("p-rm"); await nxt(); await snap("p-rn-empty"); await pg.fill("#wz-in", "10"); await snap("p-rn"); await nxt()
        # carbs: ratio as a % of calories, at most
        await snap("cb-how"); await click('[data-wpt="r"]'); await nxt()
        await snap("cb-rd"); await click('[data-wd="l"]'); await snap("cb-rd-atmost"); await nxt()
        await click('[data-wme="pct"]'); await snap("cb-rm-pct"); await nxt()
        await snap("cb-rn-pct-empty"); await pg.fill("#wz-in", "10"); await snap("cb-rn-pct"); await nxt()
        # fat: per day only
        await snap("f-how"); await click('[data-wpt="day"]'); await nxt()
        await snap("f-day"); await nxt(70)
        await snap("rank"); await nxt()
        await snap("review")
        # Edit jumps back to that macro, and Next walks forward to the review again
        await click('[data-wedit="p:how"]'); await snap("edit-p-how")
        for _ in range(25):
            if await pg.evaluate("document.querySelector('#wz-n2').textContent==='Save Rules'"):
                break
            await nxt()
        await nxt(); await pg.wait_for_timeout(400)
        saved = await pg.evaluate("({dr:DR.r,top:DR.top,goal:GOAL,mpd:localStorage.getItem('eo_mpd'),open:!!document.querySelector('#sheet .sh')})")
        want = {"c": ("l", 700), "p": ("g", 40), "rp": ("g", 10), "rcb": ("l", 10)}
        for k, (m_, v) in want.items():
            r = saved["dr"][k]
            if r["m"] != m_ or abs(r["v"] - v) > 0.01:
                probs.append(("saved", k, f"expected {m_} {v} but saved {r['m']} {r['v']}"))
        if saved["dr"]["rcb"].get("u") != "pct":
            probs.append(("saved", "rcb", "carb ratio should be a % of calories"))
        if saved["dr"]["cb"]["m"] or saved["dr"]["f"]["m"] or saved["dr"]["rf"]["m"]:
            probs.append(("saved", "limits", "limits were saved for something that has none"))
        if saved["goal"]["c"] != 2200 or saved["goal"]["f"] != 70 or saved["goal"]["p"] or saved["goal"]["cb"]:
            probs.append(("saved", "daily goals", f"expected calories 2200, fat 70 and nothing else, got {saved['goal']}"))
        if saved["open"]:
            probs.append(("saved", "Save Rules", "the wizard stayed open after saving"))
        # reopen: what was saved is what shows
        await pg.evaluate("drWiz()"); await pg.wait_for_timeout(250)
        await snap("reopen-pick")
        if not await pg.evaluate("[...document.querySelectorAll('[data-wp]')].every(b=>b.classList.contains('on'))"):
            probs.append(("reopen", "pick", "the macros that have rules are not checked when the wizard reopens"))
        await nxt(); await nxt()
        await snap("reopen-c-day")
        if (seen[-1]["input"] or {}).get("v") != "2200":
            probs.append(("reopen", "calories per day", f"shows {(seen[-1]['input'] or {}).get('v')} instead of 2200"))
        # no limits path, bad number, only one macro
        await pg.evaluate("shClose();DR=drClean({r:{},top:'c',sc:'meal'});GOAL.c=GOAL.p=GOAL.cb=GOAL.f=0;drWiz()"); await pg.wait_for_timeout(250)
        await snap("fresh-pick"); await nxt(); await snap("none"); await click("#wz-b"); await snap("none-back")
        await click('[data-wp="p"]'); await nxt(); await click('[data-wpt="g"]'); await nxt(); await nxt()
        await pg.fill("#wz-in", "0"); await nxt(); await toast_ok("zero")
        await pg.fill("#wz-in", "45"); await nxt(); await snap("rank-p-only"); await nxt(); await snap("review-p-only"); await nxt(); await pg.wait_for_timeout(300)
        r = await pg.evaluate("({p:DR.r.p,top:DR.top})")
        if r["p"]["m"] != "g" or r["p"]["v"] != 45 or r["top"] != "p":
            probs.append(("saved", "protein only", f"expected at least 45 g, ranked by protein; got {r}"))
        # worst case: every macro with every option, so Sort Foods By has seven choices (it may scroll, never clip)
        await pg.evaluate("shClose();DR=drClean({r:{},top:'c',sc:'meal'});drWiz()"); await pg.wait_for_timeout(250)
        for k in ("c", "p", "cb", "f"):
            await click(f'[data-wp="{k}"]')
        await nxt()
        for _ in range(40):
            if await pg.evaluate("((document.querySelector('.wzt')||{}).textContent||'')==='Sort Foods By'"):
                break
            await pg.evaluate("document.querySelectorAll('[data-wpt]:not(.on)').forEach(b=>b.click())")  # check every option
            await pg.wait_for_timeout(60)
            if await pg.query_selector("#wz-in"):
                await pg.fill("#wz-in", "50")
            await click("#wz-n2")
        await snap("rank-worst-case")
    except Exception as e:
        probs.append(("error", "wizard", f"could not finish the click-through: {str(e)[:200]}"))

    # --- judge every screen that was captured ---
    def avg(vals):
        return sum(vals) / len(vals) if vals else 0
    heads = [m["h2"][0] for m in seen if m["h2"]]
    backs = [m["back"][1] for m in seen if m["back"]]
    nexts = [(m["next"][0], m["next"][1], m["next"][2], m["next"][3]) for m in seen if m["next"]]
    kicks = [round(m["kick"][1], 1) for m in seen if m["kick"]]
    for m in seen:
        t = m["tag"]
        if m["hover"] > 0.5:
            probs.append(("overflow", t, f"content is {m['hover']:.0f}px wider than the screen"))
        if m["clip"]:
            probs.append(("clipped", t, "text is cut off: " + "; ".join(m["clip"][:3])))
        if m["input"] and m["input"]["over"] > 0:
            probs.append(("overflow", t, "the number does not fit in its box"))
        if m["scroll"] > 0 and "worst-case" not in t:
            probs.append(("scrolls", t, f"the screen scrolls by {m['scroll']:.0f}px; it should fit without scrolling"))
        hs = sorted({round(c[3], 1) for c in m["cards"]})
        if len(hs) > 1 and t not in ("review", "review-p-only", "edit-p-how") and not t.startswith(("rank-worst", "rank")):
            probs.append(("uneven", t, f"cards are not the same height: {hs}"))
        if m.get("rulelines", 0) > 1 and "day" in t:
            probs.append(("wrap", t, "the short \"Your Rule\" sentence for a daily goal wraps onto a second line; it should sit on one line"))
        if m["kick"] and m["h2"] and m["h2"][1] - (m["kick"][1] + m["kick"][3]) < 2:
            probs.append(("crowded", t, "the heading touches the label above it"))
        if m["input"] and m["rule"] is not None and "daily" not in t and m["input"]["v"]:
            digits = re.sub(r"[^0-9.]", "", m["input"]["v"])
            if digits and digits not in re.sub(r"[,%]", "", m["rule"]):
                probs.append(("mismatch", t, f'the box says {m["input"]["v"]} but "Your Rule" says: {m["rule"]}'))
    if heads and max(heads) - min(heads) > 0.5:
        probs.append(("misaligned", "all screens", f"headings do not start at the same left edge ({min(heads):.1f} to {max(heads):.1f})"))
    if backs and max(backs) - min(backs) > 0.5:
        probs.append(("misaligned", "all screens", f"Back/Next move up and down between screens ({min(backs):.1f} to {max(backs):.1f})"))
    if nexts and (max(n[0] for n in nexts) - min(n[0] for n in nexts) > 0.5 or max(n[2] for n in nexts) - min(n[2] for n in nexts) > 0.5):
        probs.append(("misaligned", "all screens", "the Next button changes position or width between screens"))
    if kicks and max(kicks) - min(kicks) > 0.5:
        probs.append(("misaligned", "all screens", f"the label above each heading is at different heights ({min(kicks)} to {max(kicks)})"))
    # the page's own symmetry audit on a few representative wizard screens
    try:
        for tag, js in (("pick", "drWiz()"), ("number", "drWiz();document.querySelector('[data-wp=\"c\"]').click();document.querySelector('#wz-n2').click();document.querySelector('[data-wpt=\"g\"]').click();document.querySelector('#wz-n2').click();document.querySelector('#wz-n2').click()")):
            await pg.evaluate("shClose();DR=drClean({r:{},top:'c',sc:'meal'})")
            await pg.evaluate(js)
            await pg.wait_for_timeout(500)
            for o in await pg.evaluate("__ui.audit()"):
                probs.append(("audit", f"wizard {tag}", str(o)[:200]))
    except Exception as e:
        probs.append(("error", "wizard audit", str(e)[:160]))
    probs += [("script-error", "page", e[:160]) for e in app.errors]
    await app.close()
    return probs


SCEN = {"tour": sc_tour, "card": sc_card, "load": sc_load, "scroll": sc_scroll, "audit": sc_audit, "wizard": sc_wizard, "labels": sc_labels}


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", default=str(HERE.parent.parent))
    ap.add_argument("--only", default=",".join(SCEN))
    ap.add_argument("--out", default="/tmp/ui-check")
    ap.add_argument("--engine", default="chromium")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    allp = {}
    async with async_playwright() as pw:
        br = await getattr(pw, a.engine).launch()
        for name in a.only.split(","):
            try:
                allp[name] = await SCEN[name](pw, br, a.dir, out)
            except Exception as e:
                allp[name] = [("error", name, f"check could not run: {str(e)[:200]}")]
        await br.close()
    n = 0
    for name, probs in allp.items():
        print(f"\n== {name}: {len(probs)} problem(s)")
        for k, e, m in probs:
            print(f"  [{k}] {e}\n      {m}")
        n += len(probs)
    (out / "report.json").write_text(json.dumps(allp, indent=1))
    print(f"\n{n} problem(s). Contact sheets and screenshots: {out}")
    sys.exit(1 if n else 0)


if __name__ == "__main__":
    asyncio.run(main())
