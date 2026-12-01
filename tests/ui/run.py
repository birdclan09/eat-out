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

Usage:  python3 tests/ui/run.py [--dir PATH] [--only tour,card,load,scroll,audit] [--out DIR]
Exit code 1 if any problem is found. Contact sheets are saved to --out for review.
"""
import argparse, asyncio, io, json, os, sys, time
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
            steps = [(vals[n][0], vals[n][1] - vals[n - 1][1]) for n in range(1, len(vals)) if vals[n][0] == vals[n - 1][0] + 1]
            moving = [d for _, d in steps if abs(d) > 0.3]
            if not moving:
                continue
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
    screens = [
        ("Nearby", "st.tab='rest';st.view=null;render()"),
        ("Restaurant", "(()=>{const k=Object.keys(R).find(k=>R[k].n==='Rumbi Island Grill');st.tab='rest';st.view=k;render()})()"),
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
        for o in await page.evaluate("__ui.audit()"):
            probs.append(("audit:" + o["kind"], f"{name}: {o['el']}", o["msg"]))
        if name == "Restaurant":
            await page.click("#inf-t")
            await page.wait_for_timeout(1500)
            await page.screenshot(path=str(out / "screen_Restaurant_open.png"))
            for o in await page.evaluate("__ui.audit()"):
                probs.append(("audit:" + o["kind"], f"Restaurant (card open): {o['el']}", o["msg"]))
    # pop-ups and sub-screens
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


SCEN = {"tour": sc_tour, "card": sc_card, "load": sc_load, "scroll": sc_scroll, "audit": sc_audit}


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
