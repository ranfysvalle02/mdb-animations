"""Regenerate the screenshots in docs/screenshots from a running Underdraw.

    pip install playwright && python -m playwright install chromium
    python docs/capture_screenshots.py                     # against http://127.0.0.1:8000
    python docs/capture_screenshots.py --with-ai           # also Spark, Refine, Reference, Moment, and the sparks shelf (billable Gemini calls)

It signs up a fresh m-stash member, copies the demo library (run the demo seed first), and walks the
product like a person would: desktop at 1280x800, phone at 390x844, both at 2x.
"""

import argparse
import math
import re
import secrets
import time
from pathlib import Path

from playwright.sync_api import Page, sync_playwright

from painted_fixture import painted_fox

OUT = Path(__file__).resolve().parent / "screenshots"
DESKTOP = {"viewport": {"width": 1280, "height": 800}, "device_scale_factor": 2}
PHONE = {"viewport": {"width": 390, "height": 844}, "device_scale_factor": 2, "is_mobile": True, "has_touch": True}


# Tooltips follow the (invisible) mouse; they'd only clutter the shots.
QUIET = """document.addEventListener('DOMContentLoaded', () => {
  const style = document.createElement('style');
  style.textContent = '#tooltip { display: none !important; }';
  document.head.append(style);
});"""


def shot(page: Page, name: str) -> None:
    page.wait_for_timeout(400)
    page.screenshot(path=str(OUT / name), animations="disabled")
    print(f"  {name}", flush=True)


def studio_shot(page: Page, name: str) -> None:
    """The whole drawing card (steps, tools, canvas) plus the save card, header out of the way."""
    page.evaluate("document.querySelector('.topbar').style.position = 'static'")
    page.wait_for_timeout(1200)  # let the layer list finish sliding in
    page.locator("section.studio").screenshot(path=str(OUT / name), animations="disabled")
    page.evaluate("document.querySelector('.topbar').style.position = ''")
    print(f"  {name}", flush=True)


def hide_starters(page: Page) -> None:
    """The strip floats over an empty canvas until dismissed (then it's inert for the session)."""
    page.evaluate("document.querySelector('#starter-strip.show #starter-skip')?.click()")


def card(page: Page, title: str):
    return page.locator(".card", has=page.locator(".card-title", has_text=re.compile(f"^{re.escape(title)}$"))).first


def doodle(page: Page, strokes: list[list[tuple[float, float]]]) -> None:
    """Draw with the mouse, in canvas fractions."""
    box = page.locator("#drawing").bounding_box()
    for stroke in strokes:
        x, y = stroke[0]
        page.mouse.move(box["x"] + x * box["width"], box["y"] + y * box["height"])
        page.mouse.down()
        for x, y in stroke[1:]:
            page.mouse.move(box["x"] + x * box["width"], box["y"] + y * box["height"], steps=8)
        page.mouse.up()


def wait_closed(page: Page, selector: str) -> None:
    page.wait_for_function(f"!document.querySelector('{selector}').open", timeout=90_000)


def top(page: Page, selector: str, offset: int = 64) -> None:
    """Scroll so an element sits just under the sticky header."""
    page.evaluate("([s, o]) => { const el = document.querySelector(s); window.scrollTo(0, el.getBoundingClientRect().top + scrollY - o); }",
                  [selector, offset])
    page.wait_for_timeout(500)


def home(page: Page) -> None:
    """Your assets (the library lives on the home view; the studio is one asset at a time)."""
    if page.locator("body.view-studio").count():
        page.click("#go-home")
        page.wait_for_timeout(600)


def open_asset(page: Page, asset: str) -> None:
    """An asset's page: tap its picture in Your assets."""
    home(page)
    if page.locator("#lenses:not([hidden])").count():
        page.click("#browse")
        page.wait_for_selector("#lenses[hidden]", state="attached")
        page.wait_for_selector(".card")
    top(page, "#library-heading", 70)
    card(page, asset).locator(".thumb-button").click()
    page.wait_for_selector("#asset-page[open]")
    page.wait_for_function("/\\(\\d+\\)/.test(document.querySelector('#ap-versions-count').textContent)", timeout=30_000)


def open_breakdown(page: Page, asset: str) -> None:
    open_asset(page, asset)
    page.click("#ap-breakdown")
    page.wait_for_selector("#breakdown[open]")
    page.wait_for_timeout(1200)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", default="http://127.0.0.1:8000")
    parser.add_argument("--with-ai", action="store_true", help="include the Spark, Refine, Reference, and Moment shots (billable)")
    args = parser.parse_args()
    OUT.mkdir(parents=True, exist_ok=True)
    email = f"ada-{secrets.token_hex(3)}@example.com"
    password = "draw it once, find it anywhere"

    with sync_playwright() as p:
        browser = p.chromium.launch()

        print("Phone, signed out:", flush=True)
        phone = browser.new_context(**PHONE)
        phone.add_init_script(QUIET)
        page = phone.new_page()
        page.goto(args.base)
        page.wait_for_selector("#gate[open]")
        page.wait_for_timeout(3800)  # let the ink line draw itself
        shot(page, "01-sign-in-phone.png")
        phone.close()

        print("Desktop:", flush=True)
        desk = browser.new_context(**DESKTOP)
        desk.add_init_script(QUIET)
        page = desk.new_page()
        page.on("dialog", lambda dialog: dialog.accept())  # "unsaved changes?" while hopping between drawings
        page.goto(args.base)
        page.wait_for_selector("#gate[open]")
        page.wait_for_timeout(3800)
        shot(page, "01-sign-in.png")
        page.fill("#gate-email", email)
        page.fill("#gate-password", password)
        page.click("#gate-submit")
        page.wait_for_selector("#welcome[open]", timeout=90_000)
        page.wait_for_timeout(700)
        shot(page, "02-welcome.png")
        page.click("#welcome-demo")
        wait_closed(page, "#welcome")
        page.wait_for_timeout(4000)  # vector indexes pick up the copy within a couple of seconds

        page.evaluate("window.scrollTo(0, 0)")
        page.click("#new-backdrop")
        page.wait_for_timeout(600)
        page.locator("#starter-list button", has_text="Beach").click()
        page.wait_for_timeout(900)
        studio_shot(page, "03-starter-beach.png")

        # Bring in your work: a painted PSD (as from Photoshop or Procreate), layer for layer, pixels untouched.
        psd = painted_fox(Path("/tmp") / "fox-painting.psd")
        home(page)
        page.evaluate("window.scrollTo(0, 0)")
        page.evaluate("document.getElementById('drop-zone').hidden = false")
        page.wait_for_timeout(500)
        shot(page, "03a-drop-to-bring-in.png")
        page.evaluate("document.getElementById('drop-zone').hidden = true")
        page.set_input_files("#import-file", str(psd))
        page.wait_for_selector("#library-status >> text=Draw over it", timeout=120_000)
        page.click("#library-status >> text=Draw over it")
        page.wait_for_timeout(2500)
        studio_shot(page, "03b-bring-in.png")

        if args.with_ai:  # AI Spark: artist's block, broken by one prompt that fits the canvas and the library
            home(page)
            page.evaluate("window.scrollTo(0, 0)")
            page.click("#new-asset")
            page.wait_for_timeout(600)
            page.click("#spark-now")
            page.wait_for_selector("#spark-go:not([disabled])", timeout=90_000)
            page.wait_for_timeout(900)
            shot(page, "04-spark.png")
            page.click("#spark-close")

            # Refine: AI plans the edits, the studio's code applies them to the artist's strokes
            hide_starters(page)
            top(page, "#canvas-frame", 140)
            wobbly = [(0.42 + 0.09 * math.cos(i / 20 * math.tau) + (i % 3) * 0.006, 0.4 + 0.14 * math.sin(i / 20 * math.tau)) for i in range(21)]
            doodle(page, [wobbly, [(0.37, 0.29), (0.35, 0.16), (0.4, 0.27)], [(0.47, 0.29), (0.49, 0.16), (0.44, 0.27)],
                          [(0.38, 0.38), (0.385, 0.385)], [(0.46, 0.38), (0.465, 0.385)], [(0.39, 0.46), (0.42, 0.48), (0.45, 0.46)]])
            page.click("#refine-now")
            page.fill("#refine-how", "a rounder head")
            page.click("#refine-go")
            page.wait_for_selector("#spark-tray >> text=Keep it", timeout=90_000)
            page.wait_for_timeout(1500)
            studio_shot(page, "04b-refine.png")
            page.keyboard.press("Enter")
            page.wait_for_timeout(600)

            # Reference: a visual sheet pinned beside the canvas, in the style of their layer
            page.click("#reference-now")
            page.fill("#refine-how", "its paw, seen from below")
            page.click("#refine-go")
            page.wait_for_selector("#ref-img:not([hidden])", timeout=120_000)
            page.wait_for_timeout(1500)
            studio_shot(page, "04c-reference.png")
            page.click("#ref-keep")
            page.wait_for_timeout(600)

            # Moment: the drawing, untouched, in a scene
            page.click("#moment-now")
            page.fill("#moment-how", "napping on a sunny windowsill")
            page.press("#moment-how", "Enter")
            page.wait_for_selector("#spark-tray >> text=Keep backdrop", timeout=120_000)
            page.wait_for_timeout(1500)
            studio_shot(page, "04d-moment.png")
            page.keyboard.press("Enter")
            page.wait_for_timeout(600)
            page.fill("#title", "Doodle Cat")
            page.click("#save")
            page.wait_for_selector("#drawing-status >> text=Its page", timeout=120_000)
            page.click("#drawing-status >> text=Its page")
            page.wait_for_selector("#asset-page[open] .ap-spark", timeout=30_000)
            page.wait_for_timeout(1200)
            page.locator("#ap-sparks-title").scroll_into_view_if_needed()
            page.wait_for_timeout(600)
            shot(page, "09b-sparks-shelf.png")
            page.click("#ap-close")

        home(page)
        page.wait_for_timeout(800)
        top(page, "#library-heading", 70)
        page.wait_for_timeout(800)
        shot(page, "05-library.png")

        # One query, four perspectives: none of these words are in the fox's name or tags.
        page.fill("#query", "a sly woodland animal")
        page.press("#query", "Enter")
        page.wait_for_selector("#lenses:not([hidden])", timeout=30_000)
        page.wait_for_timeout(1200)
        top(page, "#search-form", 70)
        shot(page, "06-perspectives.png")

        # Search with a drawing: a rough rocket, doodled in the studio, finds the rocket assets.
        page.fill("#query", "")
        page.click("#new-asset")
        page.wait_for_timeout(600)
        hide_starters(page)
        top(page, "#canvas-frame", 140)
        doodle(page, [
            [(0.45, 0.75), (0.5, 0.2), (0.55, 0.75), (0.45, 0.75)],  # a rocket body
            [(0.48, 0.78), (0.5, 0.9), (0.52, 0.78)],                 # flame
        ])
        home(page)
        page.click("#search-sketch")
        page.wait_for_function("document.querySelector('#library-status').textContent.includes('Atlas vector searches')", timeout=30_000)
        page.wait_for_timeout(1200)
        top(page, "#search-form", 70)
        shot(page, "08-search-by-drawing.png")

        # Patterns: the library's own vectors, compared view against view (no new embeddings)
        page.click("#patterns-open")
        page.wait_for_function("document.querySelector('#pt-status').textContent.includes('compared')", timeout=30_000)
        page.wait_for_timeout(1200)
        shot(page, "08b-patterns.png")
        page.click("#pt-close")

        open_asset(page, "Little Fox")
        page.wait_for_timeout(1500)
        shot(page, "09-asset-page.png")
        page.click("#ap-export")
        page.wait_for_selector("#export[open]")
        page.wait_for_timeout(1200)
        shot(page, "10-export.png")
        page.click("#ex-close")

        open_breakdown(page, "Little Fox")
        page.click(".bd-behind summary")
        page.click("#bd-replay")
        page.wait_for_timeout(800)  # mid-replay (a 19-stroke replay runs 2.5 s)
        shot(page, "11-watch-it-being-made.png")
        page.wait_for_timeout(3000)
        page.locator("#bd-evolution-group").scroll_into_view_if_needed()
        page.wait_for_timeout(800)
        shot(page, "12-evolution.png")
        storage = desk.storage_state()
        desk.close()

        print("Phone, signed in:", flush=True)
        phone = browser.new_context(**PHONE, storage_state=storage)
        phone.add_init_script(QUIET)
        page = phone.new_page()
        page.on("dialog", lambda dialog: dialog.accept())
        page.goto(args.base)
        page.wait_for_selector(".card", timeout=30_000)
        page.fill("#query", "something that flies")
        page.press("#query", "Enter")
        page.wait_for_selector("#lenses:not([hidden])", timeout=30_000)
        page.wait_for_timeout(1200)
        top(page, "#lenses", 70)
        shot(page, "14-search-phone.png")
        phone.close()
        browser.close()
    print(f"Done: {OUT} (account {email})", flush=True)


if __name__ == "__main__":
    started = time.monotonic()
    main()
    print(f"{time.monotonic() - started:.0f}s", flush=True)
