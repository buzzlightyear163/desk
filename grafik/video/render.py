#!/usr/bin/env python3
"""Render film.html to MP4.

  python3 render.py preview 2.5 4.5 ...   -> stills in preview/ at those seconds
  python3 render.py film                  -> out/desk-launch.mp4 (one encoded file per scene, joined with -c copy)
"""
import os, subprocess, sys, pathlib
from playwright.sync_api import sync_playwright

D = pathlib.Path(__file__).resolve().parent
FPS = 30
W, H = 1920, 1080
# scene cut points (seconds); must match S in film.html
CUTS = [0, 3.5, 5.3, 10.8, 15.0, 19.2, 22.6, 26.0]
ENC = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-r", str(FPS), "-g", str(FPS * 2)]


def page_for(p):
    b = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--allow-file-access-from-files"])
    pg = b.new_page(viewport={"width": W, "height": H}, device_scale_factor=1)
    pg.goto((D / "film.html").as_uri())
    pg.evaluate("document.fonts.ready")
    pg.wait_for_timeout(600)
    return b, pg


def preview(times):
    out = D / "preview"; out.mkdir(exist_ok=True)
    with sync_playwright() as p:
        b, pg = page_for(p)
        for t in times:
            pg.evaluate(f"render({t})")
            pg.screenshot(path=str(out / f"t{float(t):05.2f}.jpg"), type="jpeg", quality=92)
        b.close()


def film(only=None):
    out = D / "out"; out.mkdir(exist_ok=True)
    parts = []
    with sync_playwright() as p:
        b, pg = page_for(p)
        for i in range(len(CUTS) - 1):
            if only and (i + 1) not in only:
                parts.append(out / f"scene{i + 1}.mp4"); continue
            f0, f1 = round(CUTS[i] * FPS), round(CUTS[i + 1] * FPS)
            tmp, final = out / f"scene{i + 1}.tmp.mp4", out / f"scene{i + 1}.mp4"
            ff = subprocess.Popen(["ffmpeg", "-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", str(FPS), "-c:v", "mjpeg", "-i", "-", *ENC, str(tmp)], stdin=subprocess.PIPE)
            for f in range(f0, f1):
                pg.evaluate(f"render({f / FPS})")
                ff.stdin.write(pg.screenshot(type="jpeg", quality=92))
            ff.stdin.close()
            if ff.wait() != 0:
                sys.exit(f"ffmpeg failed on scene {i + 1}")
            os.replace(tmp, final)
            parts.append(final)
            print("scene", i + 1, f1 - f0, "frames")
        b.close()
    lst = out / "list.txt"
    lst.write_text("".join(f"file '{x.name}'\n" for x in parts))
    tmp, final = out / "desk-launch.tmp.mp4", out / "desk-launch.mp4"
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(lst), "-c", "copy", "-movflags", "+faststart", str(tmp)], check=True)
    os.replace(tmp, final)
    print("->", final)


if __name__ == "__main__":
    if sys.argv[1] == "preview":
        preview(sys.argv[2:])
    else:
        film([int(x) for x in sys.argv[2:]] or None)
