#!/usr/bin/env python3
"""Downloads the ~400 px photos named in the master data and draws contact sheets to check them by eye.

  python3 -I photos.py download [--root prisma/master-data]   # into ~/.cache/nearcart-master-data/photos
  python3 -I photos.py sheets --out DIR [--only item|variant] [--match text]
"""
import argparse, concurrent.futures, glob, http.client, io, json, os, threading, time, urllib.parse

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont, ImageOps

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(os.path.dirname(os.path.dirname(HERE)), "prisma", "master-data")
CACHE = os.path.expanduser("~/.cache/nearcart-master-data/photos")
AGENT = "grocery-catalog-photo-picker/1.0 (python-urllib)"
TURN = json.load(open(os.path.join(HERE, "curated", "turned-photos.json")))  # photos taken sideways: address -> degrees to turn left
COVER = json.load(open(os.path.join(HERE, "curated", "covered-prices.json")))  # printed prices: address -> boxes [left, top, right, bottom] on the ~400 px copy


def wanted(root, include_sample):
    """(file name, url, label) for every item photo and every size photo that differs from it."""
    for path in sorted(glob.glob(os.path.join(root, "**", "items", "*.json"), recursive=True)):
        if not include_sample and f"{os.sep}sample{os.sep}" in path:
            continue
        for item in json.load(open(path, encoding="utf-8")):
            main = item["photo"]["url"] if item.get("photo") else None
            default = next((v for v in item["variants"] if v["isDefault"]), None)
            size = default["names"]["EN"] if default else ""
            if main:
                yield item["code"], main, f"{item['names']['EN']} | {size}", "item"
            for variant in item["variants"]:
                if variant.get("photo") and variant["photo"]["url"] != main:
                    yield f"{item['code']}--{variant['code']}", variant["photo"]["url"], f"{item['names']['EN']} | {variant['names']['EN']}", "variant"


open_connections = threading.local()  # one kept-open connection per site and thread: far quicker than a new one per photo


def read(url, hops=0):
    parts = urllib.parse.urlsplit(url)
    lines = open_connections.__dict__.setdefault("lines", {})
    if parts.netloc not in lines:
        lines[parts.netloc] = http.client.HTTPSConnection(parts.netloc, timeout=40)
    try:
        lines[parts.netloc].request("GET", parts.path + (f"?{parts.query}" if parts.query else ""), headers={"User-Agent": AGENT})
        reply = lines[parts.netloc].getresponse()
        body = reply.read()
    except Exception:
        lines.pop(parts.netloc).close()
        raise
    if reply.status in (301, 302, 303, 307, 308) and hops < 4:
        return read(urllib.parse.urljoin(url, reply.headers["Location"]), hops + 1)
    if reply.status != 200:
        raise OSError(f"HTTP {reply.status}")
    return body


def cover(image, box):
    """Takes the printing inside the box away and fills it from the pack around it, so an empty badge stays an empty badge."""
    left, top, right, bottom = box
    area = (max(0, left - 6), max(0, top - 6), min(image.width, right + 6), min(image.height, bottom + 6))
    part = image.crop(area)
    inner = (left - area[0], top - area[1], right - area[0], bottom - area[1])
    # the colour most of the box has is the ground, everything clearly different from it is printing
    few = part.crop(inner).filter(ImageFilter.MedianFilter(3)).quantize(5, method=Image.Quantize.MEDIANCUT)
    main = max(few.getcolors())[1]
    ground = tuple(few.getpalette()[main * 3:main * 3 + 3])
    apart = ImageChops.difference(part, Image.new("RGB", part.size, ground)).split()
    apart = ImageChops.lighter(ImageChops.lighter(apart[0], apart[1]), apart[2])
    printing = apart.point(lambda v: 255 if v > 26 else 0).filter(ImageFilter.MaxFilter(5))
    mask = Image.new("L", part.size, 0)
    mask.paste(printing.crop(inner), inner[:2])
    part.paste(ground, (0, 0, *part.size), mask)
    for _ in range(max(60, (right - left + bottom - top) * 2)):  # let the colours around it run in
        part.paste(part.filter(ImageFilter.BoxBlur(1)), (0, 0), mask)
    image.paste(part, area[:2])


def fetch(job):
    name, url, _, _ = job
    target = os.path.join(CACHE, name + ".jpg")
    stamp = target + ".url"
    if os.path.exists(target) and os.path.exists(stamp) and open(stamp).read() == url:
        return None
    for attempt in range(4):
        try:
            image = ImageOps.exif_transpose(Image.open(io.BytesIO(read(url)))).convert("RGB")
            turn = TURN.get(url.split("#")[0])
            if turn:
                image = image.rotate(turn, expand=True)
            image.thumbnail((400, 400))
            for box in COVER.get(url.split("#")[0], []):
                cover(image, box)
            image.save(target, "JPEG", quality=86)
            open(stamp, "w").write(url)
            time.sleep(0.15)
            return None
        except Exception as error:
            problem = f"{name}: {error}"
            time.sleep(2 * (attempt + 1))
    return problem


def sheets(jobs, out, columns=8, rows=5, cell=190):
    os.makedirs(out, exist_ok=True)
    font = ImageFont.load_default(12)
    per = columns * rows
    for page in range(0, len(jobs), per):
        sheet = Image.new("RGB", (columns * cell, rows * (cell + 34)), "white")
        draw = ImageDraw.Draw(sheet)
        for index, (name, _, label, _) in enumerate(jobs[page:page + per]):
            x, y = index % columns * cell, index // columns * (cell + 34)
            path = os.path.join(CACHE, name + ".jpg")
            if os.path.exists(path):
                image = Image.open(path)
                image.thumbnail((cell - 6, cell - 6))
                sheet.paste(image, (x + 3, y + 3))
            text = f"{page + index} {label}"
            draw.text((x + 3, y + cell - 1), text[:30], fill="black", font=font)
            draw.text((x + 3, y + cell + 13), text[30:60], fill="black", font=font)
        sheet.save(os.path.join(out, f"sheet-{page // per:03d}.jpg"), quality=80)
    print(f"{len(jobs)} photos on {(len(jobs) + per - 1) // per} sheets in {out}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["download", "sheets"])
    parser.add_argument("--root", default=ROOT)
    parser.add_argument("--out")
    parser.add_argument("--only", choices=["item", "variant"])
    parser.add_argument("--match", default="")
    options = parser.parse_args()
    jobs = [job for job in wanted(options.root, "sample" in options.root) if options.match in job[0]
            and (not options.only or job[3] == options.only)]
    jobs.sort(key=lambda job: job[3] != "item")  # item photos first, then the ones of other sizes
    os.makedirs(CACHE, exist_ok=True)
    if options.command == "sheets":
        return sheets(jobs, options.out)
    with concurrent.futures.ThreadPoolExecutor(2) as pool:
        problems = [p for p in pool.map(fetch, jobs) if p]
    print(f"{len(jobs)} photos wanted, {len(problems)} failed")
    for problem in problems:
        print(" ", problem)


main()
