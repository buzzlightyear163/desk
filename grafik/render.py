# Renders grafik/graphics.html into the PNGs in grafik/out and the site's og.png / fav.png.
from playwright.sync_api import sync_playwright
from PIL import Image
import os
D = os.path.dirname(os.path.abspath(__file__)); OUT = os.path.join(D, "out"); os.makedirs(OUT, exist_ok=True)
with sync_playwright() as p:
    b = p.chromium.launch(); pg = b.new_page(viewport={"width": 1800, "height": 1200}, device_scale_factor=1)
    pg.goto("file://" + os.path.join(D, "graphics.html")); pg.wait_for_timeout(800)
    for k in ["banner", "launch", "og"]:  # pfp comes from grafikkit (pfp.json)
        pg.locator("#" + k).screenshot(path=os.path.join(OUT, k + ".png"))
    pg2 = b.new_page(viewport={"width": 600, "height": 600}, device_scale_factor=1)
    pg2.goto("file://" + os.path.join(D, "graphics.html")); pg2.wait_for_timeout(500)
    pg2.locator("#fav").screenshot(path=os.path.join(OUT, "fav-256.png"), omit_background=True)
    b.close()
Image.open(os.path.join(OUT, "fav-256.png")).resize((64, 64), Image.LANCZOS).save(os.path.join(OUT, "fav.png"))
Image.open(os.path.join(OUT, "og.png")).save(os.path.join(D, "..", "og.png"))
Image.open(os.path.join(OUT, "fav-256.png")).resize((64, 64), Image.LANCZOS).save(os.path.join(D, "..", "fav.png"))
print("ok")
