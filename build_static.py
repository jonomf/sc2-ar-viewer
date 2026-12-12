"""Build a static copy of the viewer that plays recordings with no bridge: dist/ (or a folder you name).
Host it anywhere (GitHub Pages, a claude.ai artifact, any static server) and open index.html.

    python build_static.py [out_dir] [--raw]

--raw keeps recordings as binary .sc2rec (GitHub Pages serves any file); without it they're stored as
base64 .txt for hosts that only serve known file types (claude.ai artifacts).
"""
import base64
import json
import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(HERE, "web")
SKIP_DIRS = {"__pycache__", "vendor"}  # three.js comes from a CDN instead (same version as web/vendor)
CDN = "https://cdn.jsdelivr.net/npm/three@0.170.0/"
SKIP_FILES = {"cast.html"}            # screen sharing needs the bridge


def build(out, raw=False):
    if os.path.exists(out):
        shutil.rmtree(out)
    for root, dirs, files in os.walk(WEB):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        rel = os.path.relpath(root, WEB)
        for f in files:
            if f in SKIP_FILES or f.startswith("."):
                continue
            dst = os.path.join(out, rel, f)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copyfile(os.path.join(root, f), dst)
    idx = os.path.join(out, "index.html")
    html = open(idx, encoding="utf-8").read()
    meta = ('<meta name="sc2-mode" content="recordings">\n'
            '<meta name="claude:search" content="A 3D tabletop miniature of a StarCraft II game, played back from a '
            'recording: terrain, units, fights and timeline markers on a board you can orbit, zoom and scrub. '
            'Works on a phone; a replay viewer.">\n')
    html = html.replace("<title>SC2 Miniature</title>\n", "<title>SC2 Miniature</title>\n" + meta, 1)
    open(idx, "w", encoding="utf-8").write(html)
    # recordings as base64 text (.sc2rec.txt): some static hosts only serve known file types
    rec = os.path.join(out, "recordings")
    if os.path.isdir(rec) and not raw:
        for f in os.listdir(rec):
            if f.endswith(".sc2rec"):
                with open(os.path.join(rec, f), "rb") as fi, open(os.path.join(rec, f + ".txt"), "wb") as fo:
                    fo.write(base64.b64encode(fi.read()))
                os.remove(os.path.join(rec, f))
        ip = os.path.join(rec, "index.json")
        if os.path.exists(ip):
            idx_list = json.load(open(ip))
            for e in idx_list:
                if e["file"].endswith(".sc2rec"):
                    e["file"] += ".txt"
            json.dump(idx_list, open(ip, "w"), indent=1)
    for page in ("index.html", "models.html"):
        p = os.path.join(out, page)
        h = open(p, encoding="utf-8").read()
        h = h.replace('"./vendor/three.module.js"', f'"{CDN}build/three.module.js"').replace('"./vendor/addons/"', f'"{CDN}examples/jsm/"')
        assert "./vendor/" not in h, page
        open(p, "w", encoding="utf-8").write(h)
    n = sum(len(f) for _, _, f in os.walk(out))
    print(f"built {out}: {n} files")


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    build(os.path.abspath(args[0] if args else os.path.join(HERE, "dist")), raw="--raw" in sys.argv)
