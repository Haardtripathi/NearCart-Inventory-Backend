#!/usr/bin/env python3
"""Finds free photos on Wikimedia Commons for goods without a brand.

  python3 -I commons.py search "<item code>=<what>" ... --out DIR           # candidates + thumbnails
        <what> is search words, or  cat:<Commons category>  page:<English Wikipedia page>  file:<file name>;  several searches: a|b
  python3 -I commons.py pick candidates.json "<item code>=<n>" ...          # save chosen ones to curated/commons-photos.json

Only CC0, public domain, CC BY and CC BY-SA files are offered. One request at a time.
"""
import argparse, html, json, os, re, time, urllib.parse, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
AGENT = "grocery-catalog-photo-picker/1.0 (python-urllib)"
UNLIKELY = re.compile(r"tree|plant|flower|blossom|leaf|seedling|field|farm|curry|soup|salad|recipe|juice|dish|museum|drawing|botan|18\d\d|19\d\d|insect|disease|MHNT|vendor|seller|woman|\bman\b|stamp|poster|painting", re.I)
FREE = re.compile(r"^(cc0|public domain|cc by(-sa)? \d\.\d( [a-z]{2,3})?|pd.*)$", re.I)


def fetch(url):
    for attempt in range(8):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": AGENT}), timeout=30) as reply:
                return reply.read()
        except Exception as error:  # 429 (too many requests) and short network drops: wait as asked, then try again
            if attempt == 7 or getattr(error, "code", 0) in (400, 404):
                raise
            asked = (getattr(error, "headers", None) or {}).get("Retry-After", "")
            time.sleep(min(int(asked), 120) if asked.isdigit() else 5 * (attempt + 1))


def plain(value):
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", value or ""))).strip()


def file_names(words):
    if words.startswith("page:"):
        query = {"action": "query", "format": "json", "titles": words[5:], "redirects": 1, "prop": "pageimages|images", "piprop": "name", "imlimit": 60}
        pages = json.loads(fetch("https://en.wikipedia.org/w/api.php?" + urllib.parse.urlencode(query)))["query"]["pages"].values()
        page = next(iter(pages))
        names = [page.get("pageimage")] + [i["title"].split(":", 1)[1] for i in page.get("images", [])]
        return [n for n in dict.fromkeys(names) if n and re.search(r"\.(jpe?g|png|webp)$", n, re.I) and not re.search(r"flag|map|logo|icon|K.hler|Blanco|illustration|symbol", n, re.I)]
    return [words[5:]]


def search(words, limit):
    names = []
    if words.startswith("cat:"):
        source = {"generator": "categorymembers", "gcmtitle": "Category:" + words[4:], "gcmtype": "file", "gcmlimit": 50}
    elif words.startswith(("page:", "file:")):
        names = file_names(words)
        if not names:
            return []
        source = {"titles": "|".join("File:" + n for n in names[:20])}
    else:
        source = {"generator": "search", "gsrnamespace": 6, "gsrlimit": 14, "gsrsearch": words + " filetype:bitmap"}
    query = {"action": "query", "format": "json", **source, "prop": "imageinfo", "iiprop": "url|extmetadata|mime|size", "iiurlwidth": 500}
    for attempt in range(6):
        data = json.loads(fetch("https://commons.wikimedia.org/w/api.php?" + urllib.parse.urlencode(query)))
        if "error" not in data:
            break
        time.sleep(5 * (attempt + 1))  # "search is currently too busy"
    found = []
    order = {name.replace("_", " "): place for place, name in enumerate(names)}
    for page in sorted(data.get("query", {}).get("pages", {}).values(), key=lambda p: p.get("index", order.get(p["title"].split(":", 1)[1], 99))):
        info = (page.get("imageinfo") or [{}])[0]
        meta = {k: plain(v.get("value")) if isinstance(v.get("value"), str) else "" for k, v in info.get("extmetadata", {}).items()}
        licence = meta.get("LicenseShortName", "")
        if info.get("mime") not in ("image/jpeg", "image/png", "image/webp") or not FREE.match(licence) or info.get("width", 0) < 400:
            continue
        found.append({"title": page["title"], "thumb": info["thumburl"].split("?")[0], "originalUrl": info["url"].split("?")[0], "licence": licence,
                      "attribution": (meta.get("Artist") or meta.get("Credit") or "Unknown author")[:160], "sourcePage": info["descriptionurl"]})
    if words.startswith("cat:"):  # a category is sorted by name: take photos spread over it, leaving out unlikely names
        likely = [f for f in found if not UNLIKELY.search(f["title"])] or found
        step = max(1, len(likely) / limit)
        found = [likely[int(place * step)] for place in range(min(limit, len(likely)))]
    return found[:limit]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["search", "pick"])
    parser.add_argument("args", nargs="+")
    parser.add_argument("--out")
    parser.add_argument("--limit", type=int, default=5)
    parser.add_argument("--skip-known", action="store_true", help="leave codes alone that have candidates in --out")
    options = parser.parse_args()
    if options.command == "search":
        os.makedirs(options.out, exist_ok=True)
        path = os.path.join(options.out, "candidates.json")
        known = json.load(open(path)) if os.path.exists(path) else {}
        for arg in options.args:
            code, words = arg.split("=", 1)
            if options.skip_known and known.get(code):
                continue
            known[code] = []
            for query in words.split("|"):  # several searches for one code: --limit photos from each
                have = {found["title"] for found in known[code]}
                known[code] += [found for found in search(query, options.limit) if found["title"] not in have]
                time.sleep(1)
            for index, item in enumerate(known[code]):
                target = os.path.join(options.out, f"{code}__{index}.jpg")
                try:
                    open(target, "wb").write(fetch(re.sub(r"/\d+px-", "/250px-", item["thumb"])))
                except Exception as error:
                    print("skip", item["title"], error)
                time.sleep(1)
            json.dump(known, open(path, "w"), ensure_ascii=False, indent=1)
            print(code, len(known[code]))
    else:
        candidates = json.load(open(options.args[0]))
        path = os.path.join(HERE, "curated", "commons-photos.json")
        chosen = json.load(open(path)) if os.path.exists(path) else {}
        for arg in options.args[1:]:
            code, index = arg.rsplit("=", 1)
            item = candidates[code][int(index)]
            chosen[code] = {"url": item["thumb"], "originalUrl": item["originalUrl"], "licence": item["licence"],
                            "attribution": item["attribution"], "sourcePage": item["sourcePage"]}
        json.dump(dict(sorted(chosen.items())), open(path, "w"), ensure_ascii=False, indent=1)
        print(len(chosen), "photos chosen")


main()
