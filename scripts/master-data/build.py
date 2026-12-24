#!/usr/bin/env python3
"""Builds prisma/master-data/<industry>/*.json from the hand-curated lists in ./curated and the raw
Open Food/Beauty/Products Facts rows (which stay outside git, see --raw).

  python3 -I scripts/master-data/build.py                 # write the JSON files
  python3 -I scripts/master-data/build.py --check         # validate only
  python3 -I scripts/master-data/build.py --resolve-ids   # rewrite row ids (f12, b3, p9) to barcodes

Curated line: code|category|brand|EN|HI|GU|aliases|variants
  ~ in a name is the brand's name in that language. Aliases are ;-separated, language prefix
  optional (hi:, gu:, en:); without one it is worked out from the script (Latin -> EN).
  A variant is <barcode or row id>[=size][flags] or @size (no barcode). Flags: * default size,
  - its photo is unusable, ! its barcode is wrong for this size. Lines starting with # are notes.

Short form while writing: a line "@<category> <brand>" and below it EN|HI|GU|aliases|variants. The
category may leave out "grocery_"; the code is made from the English name. --resolve-ids turns short
lines into full ones, so that a code stays the same when a name is corrected later.
"""
import argparse, collections, hashlib, json, os, re, sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
OUT = os.path.join(ROOT, "prisma", "master-data")
CACHE = os.path.expanduser("~/.cache/nearcart-master-data")
FETCHED = "2026-12-23"
SOURCES = {
    "food": ("Open Food Facts", "https://world.openfoodfacts.org"),
    "beauty": ("Open Beauty Facts", "https://world.openbeautyfacts.org"),
    "products": ("Open Products Facts", "https://world.openproductsfacts.org"),
}
UNITS = {"g": ("g", 1), "kg": ("g", 1000), "ml": ("ml", 1), "l": ("ml", 1000), "pcs": ("pcs", 1),
         "m": ("m", 1), "pair": ("pair", 1), "sheets": ("sheets", 1), "bunch": ("bunch", 1), "dozen": ("dozen", 1)}
UNIT_NAMES = {
    "g": ("g", "ग्राम", "ગ્રામ"), "kg": ("kg", "किलो", "કિલો"), "ml": ("ml", "मिली", "મિલી"), "l": ("L", "लीटर", "લિટર"),
    "pcs": ("pcs", "पीस", "પીસ"), "m": ("m", "मीटर", "મીટર"), "pair": ("pair", "जोड़ी", "જોડી"),
    "sheets": ("sheets", "शीट", "શીટ"), "bunch": ("bunch", "गुच्छा", "ઝૂડી"), "dozen": ("dozen", "दर्जन", "ડઝન"),
}
errors, warnings, unknown = [], [], []


def load_rows(raw):
    by_id, by_code = {}, {}
    for name, prefix in (("food", "f"), ("beauty", "b"), ("products", "p")):
        path = os.path.join(raw, name + ".jsonl")
        if not os.path.exists(path):
            path = os.path.join(raw, name + ".partial.jsonl")
        if not os.path.exists(path):
            continue
        for index, line in enumerate(open(path, encoding="utf-8")):
            try:
                row = json.loads(line)
            except ValueError:
                continue  # last, half-written line of a file that is still being streamed
            row["src"] = name
            by_id[f"{prefix}{index}"] = row
            by_code.setdefault(row["code"], row)
    return by_id, by_code


def ean_ok(code):
    if not code.isdigit() or len(code) not in (8, 12, 13, 14):
        return False
    digits = [int(d) for d in code]
    total = sum(d * (3 if i % 2 == 0 else 1) for i, d in enumerate(reversed(digits[:-1])))
    return (10 - total % 10) % 10 == digits[-1]


def clean_barcode(code):
    """13 digits for EAN-13; 8 or 12 kept as printed. None when the check digit is wrong."""
    if len(code) == 13 and code.startswith("00000"):
        code = code[5:]
    elif len(code) == 13 and code.startswith("0"):
        code = code[1:]
    # In-store codes (20-29) are printed by a single shop and mean nothing elsewhere.
    if len(code) == 13 and code[0] == "2":
        return None
    return code if ean_ok(code) else None


# loose, unbranded cereals, dals, flours, curd, chaas and jaggery carry no GST; packed ones do
NOT_PACKED = re.compile(r"^grocery_loose_(wheat|bajra|jowar|ragi|barley|dry_maize|poha|mamra|dalia|moraiyo|rajgira|bhakri|besan|maida|maize|rice_flour|singhara|"
                        r".*_rice$|.*_dal$|moong|masoor|urad_whole|kabuli|kala_chana|rajma|lobia|moth$|dry_white_peas|dry_green_peas|vaal|curd$|chaas$|jaggery$)")
SIZE = re.compile(r"^(?:(\d+)x)?(\d+(?:\.\d+)?)(kg|g|ml|l|pcs|m|pair|sheets|bunch|dozen)$")
FREE = re.compile(r"(?<![\d.])(?:(\d+)\s*[x×*]\s*)?(\d+(?:[.,]\d+)?)\s*(kgs?|kilograms?|gms?|grms?|grams?|gr|g|mls?|milliliters?|ltrs?|lit(?:er|re)s?|l|pcs|pieces|pads|n|u)\b\.?", re.I)


def normalise_size(text):
    text = (text or "").strip().lower().replace("℮", "").replace(" e", "")
    match = FREE.search(text)
    if not match:
        return None
    count, value, unit = match.groups()
    value = value.replace(",", ".")
    if unit.startswith(("kg", "kilo")): unit = "kg"
    elif unit.startswith(("ml", "milli")): unit = "ml"
    elif unit.startswith("g"): unit = "g"
    elif unit.startswith("l"): unit = "l"
    else: unit = "pcs"
    number = float(value)
    if number <= 0:
        return None
    if unit in ("g", "ml") and number >= 1000 and number % 50 == 0:
        number, unit = number / 1000, {"g": "kg", "ml": "l"}[unit]
    if unit in ("kg", "l") and number < 1:
        number, unit = round(number * 1000, 3), {"kg": "g", "l": "ml"}[unit]
    value = f"{number:g}"
    return f"{count}x{value}{unit}" if count and int(count) > 1 else f"{value}{unit}"


def size_parts(size):
    match = SIZE.match(size)
    if not match:
        return None
    count, value, unit = match.groups()
    count, value = int(count or 1), float(value)
    base, factor = UNITS[unit]
    names = {}
    for lang, label in zip(("EN", "HI", "GU"), UNIT_NAMES[unit]):
        if unit == "pcs" and value == 1 and lang == "EN":
            label = "pc"
        names[lang] = (f"{count} x " if count > 1 else "") + f"{value:g} {label}"
    return {"code": size.upper().replace(".", "_"), "names": names, "total": round(count * value * factor, 3), "base": base,
            "count": count, "value": value, "unit": unit}


def read_table(name):
    path = os.path.join(HERE, "curated", name)
    with open(path, encoding="utf-8") as handle:
        for number, line in enumerate(handle, 1):
            line = line.rstrip("\n")
            if line.strip() and not line.startswith("#"):
                yield number, [part.strip() for part in line.split("|")]


def short_code(brand, en):
    text = en.replace("~", brand + " ").lower().replace("&", " ").replace("'", "")
    return re.sub(r"[^a-z0-9]+", "_", text).strip("_")


def read_items(file):
    """Curated lines in full form, whatever form they were written in."""
    category = brand = ""
    for number, parts in read_table(file):
        if len(parts) == 1 and parts[0].startswith("@"):
            category, brand = (parts[0][1:].split() + [""])[:2]
            if not category.startswith(("grocery_", "bakery_fresh", "pharmacy_")):
                category = "grocery_" + category
            continue
        if len(parts) == 5:
            parts = [short_code(brand, parts[0]), category, brand] + parts
        yield number, parts


def alias(value):
    match = re.match(r"^(en|hi|gu):(.*)$", value.strip())
    if match:
        return {"language": match.group(1).upper(), "value": match.group(2).strip()}
    value = value.strip()
    language = "HI" if re.search(r"[\u0900-\u097f]", value) else "GU" if re.search(r"[\u0a80-\u0aff]", value) else "EN"
    return {"language": language, "value": value}


def split_aliases(text):
    return [alias(part) for part in (text or "").split(";") if part.strip()]


def photo_of(row):
    name, site = SOURCES[row["src"]]
    url = row.get("image_url")
    if not url:
        return None
    return {"url": url, "originalUrl": url, "licence": "CC BY-SA 3.0", "attribution": f"{name} contributors",
            "sourcePage": f"{site}/product/{row['code']}"}


def without_price(photo, covered):
    """A price printed on the pack goes out of date, so photos.py covers it. The mark behind the address makes the changed copy a photo of its own."""
    spots = covered.get(photo["url"]) if photo else None
    if not spots:
        return photo
    mark = hashlib.md5(json.dumps(spots).encode()).hexdigest()[:6]
    return {**photo, "url": f"{photo['url']}#no-price-{mark}", "attribution": f"{photo['attribution']} (printed price covered by NearCart)"}


def source_of(row):
    name, site = SOURCES[row["src"]]
    return {"name": name, "url": f"{site}/product/{row['code']}", "licence": "ODbL 1.0", "fetchedAt": FETCHED}


OWN = {"name": "NearCart", "url": None, "licence": "Own work", "fetchedAt": FETCHED}


def load_categories():
    result = collections.OrderedDict()
    order = collections.Counter()
    for number, parts in read_table("categories.txt"):
        code, slug, parent, icon, en, hi, gu, tax, aliases = (parts + [""] * 9)[:9]
        industry = code.split("_")[0]
        taken_over = slug.endswith("*")
        slug = slug.rstrip("*")
        if not re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", slug) or any(c["industry"] == industry and c["slug"] == slug for c in result.values()):
            errors.append(f"categories.txt:{number}: slug {slug!r} is not valid or used twice")
        order[parent] += 1
        if code in result:
            errors.append(f"categories.txt:{number}: duplicate {code}")
        if parent and (parent not in result or result[parent]["parentCode"]):
            errors.append(f"categories.txt:{number}: parent {parent} missing or too deep")
        result[code] = {"industry": industry, "code": code, "slug": slug, "takesOver": slug if taken_over else None, "parentCode": parent or None, "sortOrder": order[parent] * 10,
                        "iconKey": icon or None, "imageUrl": None, "names": {"EN": en, "HI": hi, "GU": gu}, "descriptions": {},
                        "_tax": tax or None, "_aliases": split_aliases(aliases)}
    return result


def load_brands():
    result = collections.OrderedDict()
    for number, parts in read_table("brands.txt"):
        code, en, hi, gu, aliases = (parts + [""] * 5)[:5]
        if code in result:
            errors.append(f"brands.txt:{number}: duplicate {code}")
        result[code] = {"code": code, "names": {"EN": en, "HI": hi or en, "GU": gu or en}, "logo": None, "_aliases": split_aliases(aliases)}
    return result


def load_json(name, default):
    path = os.path.join(HERE, "curated", name)
    return json.load(open(path, encoding="utf-8")) if os.path.exists(path) else default


def item_files():
    folder = os.path.join(HERE, "curated", "items")
    return [os.path.join("items", name) for name in sorted(os.listdir(folder)) if name.endswith(".txt")]


def build(raw):
    by_id, by_code = load_rows(raw)
    categories, brands = load_categories(), load_brands()
    commons = load_json("commons-photos.json", {})
    rejected = set(load_json("rejected-photos.json", []))
    covered = load_json("covered-prices.json", {})
    items, seen_barcodes, seen_codes, seen_names = [], {}, set(), {}
    for file in item_files():
        for number, parts in read_items(file):
            where = f"{file}:{number}"
            if len(parts) != 8:
                errors.append(f"{where}: {len(parts)} fields, expected 8")
                continue
            code, category, brand, en, hi, gu, aliases, variants = parts
            if category not in categories or not categories[category]["parentCode"]:
                errors.append(f"{where}: unknown or top-level category {category}")
                continue
            if brand and brand not in brands:
                errors.append(f"{where}: unknown brand {brand}")
                continue
            industry = categories[category]["industry"]
            code = f"{industry}_{code}"
            if code in seen_codes or not re.fullmatch(r"[a-z0-9_]+", code):
                errors.append(f"{where}: duplicate or bad code {code}")
            seen_codes.add(code)
            names = {}
            for lang, value in (("EN", en), ("HI", hi), ("GU", gu)):
                names[lang] = re.sub(r"\s+", " ", value.replace("~", brands[brand]["names"][lang] if brand else "")).strip()
                if not names[lang]:
                    errors.append(f"{where}: missing {lang} name")
            key = (industry, names["EN"].lower())
            if key in seen_names:
                errors.append(f"{where}: same name as {seen_names[key]}")
            seen_names[key] = code
            built, default = [], None
            for order, token in enumerate(variants.split()):
                match = re.fullmatch(r"(@|[fbp]\d+|\d{6,14})(?:=?([0-9.x]+[a-z]+|\?))?([*!^-]*)", token)
                if not match:
                    errors.append(f"{where}: cannot read variant {token}")
                    continue
                ref, size, flags = match.groups()
                row = None
                if ref != "@":
                    row = by_id.get(ref) or by_code.get(ref) or by_code.get(ref.zfill(13))
                    if not row:
                        warnings.append(f"{where}: raw row {ref} not found")
                        continue
                if size == "?":
                    unknown.append((code, names["EN"], row))
                    continue
                size = size or (normalise_size(row.get("quantity")) or normalise_size(row.get("product_name")) if row else None)
                info = size_parts(size) if size else None
                if not info:
                    errors.append(f"{where}: no size for {token} ({row and row.get('product_name')} / {row and row.get('quantity')})")
                    continue
                if any(v["code"] == info["code"] for v in built):
                    errors.append(f"{where}: size {info['code']} twice")
                    continue
                barcode = None
                if row and "!" not in flags and "^" not in flags:
                    barcode = clean_barcode(row["code"])
                    if not barcode:
                        warnings.append(f"{where}: barcode {row['code']} fails its check digit, left empty")
                    elif barcode in seen_barcodes:
                        errors.append(f"{where}: barcode {barcode} already on {seen_barcodes[barcode]}")
                        barcode = None
                    else:
                        seen_barcodes[barcode] = code
                photo = photo_of(row) if row and "-" not in flags and row["code"] not in rejected else None
                variant = {"code": info["code"], "names": info["names"], "skuSuffix": info["code"], "barcode": barcode,
                           "attributes": {"size": info["names"]["EN"], "netQuantity": info["total"], "netUnit": info["base"]},
                           "weight": info["total"] if info["base"] == "g" else None, "unitCode": "pcs" if info["base"] in ("pcs", "dozen") and not row else "pack",
                           "isDefault": False, "sortOrder": 0, "mrp": None, "sellingPrice": None, "photo": photo,
                           "source": source_of(row) if row else OWN, "_total": info["total"], "_star": "*" in flags}
                if "^" in flags:  # the pack shows no size: this is the usual one, so the barcode stays empty
                    variant["attributes"]["sizeNote"] = "usual pack size, not read from the pack"
                if info["count"] > 1:
                    variant["attributes"]["packCount"] = info["count"]
                built.append(variant)
            if not built:
                if not any(entry[0] == code for entry in unknown):
                    errors.append(f"{where}: no usable size")
                continue
            default = next((v for v in built if v["_star"]), built[0])
            built.sort(key=lambda v: (v["attributes"]["netUnit"], v["_total"], v["code"]))
            for index, variant in enumerate(built):
                variant["isDefault"], variant["sortOrder"] = variant is default, (index + 1) * 10
            photo = default["photo"] or next((v["photo"] for v in built if v["photo"]), None) or commons.get(code)
            all_aliases, seen = [], set()
            for entry in split_aliases(aliases) + categories[category]["_aliases"] + (brands[brand]["_aliases"] if brand else []):
                if entry["value"].lower() not in seen:
                    seen.add(entry["value"].lower())
                    all_aliases.append(entry)
            photo = without_price(photo, covered)
            for variant in built:
                variant["photo"] = without_price(variant["photo"], covered)
                del variant["_total"], variant["_star"]
            items.append({"industry": industry, "code": code, "categoryCode": category, "brandCode": brand or None, "productType": "VARIABLE",
                          "names": names, "shortNames": {}, "descriptions": {}, "aliases": all_aliases, "trackMethod": "PIECE", "unitCode": "pack",
                          "taxCode": "GST0" if NOT_PACKED.match(code) else categories[category]["_tax"], "tags": [], "photo": photo, "source": default["source"], "variants": built,
                          "_file": categories[category]["parentCode"].split("_", 1)[1]})
    return categories, brands, items


def write_json(path, value):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(value, handle, ensure_ascii=False, indent=1)
        handle.write("\n")


def public(entry):
    return {key: value for key, value in entry.items() if not key.startswith("_") and key != "industry"}


def write_out(root, categories, brands, items, keep_all_categories=True):
    used = set()
    for item in items:
        used.update((item["categoryCode"], categories[item["categoryCode"]]["parentCode"]))
    written = set()
    for industry in sorted({item["industry"] for item in items}):
        base, mine = os.path.join(root, industry), [i for i in items if i["industry"] == industry]
        write_json(os.path.join(base, "categories.json"), [public(c) for c in categories.values() if c["industry"] == industry and c["code"] in used])
        used_brands = {i["brandCode"] for i in mine}
        write_json(os.path.join(base, "brands.json"), [public(b) for b in brands.values() if b["code"] in used_brands])
        groups = collections.OrderedDict()
        for item in mine:
            groups.setdefault(item["_file"], []).append(public(item))
        for name, group in groups.items():
            path = os.path.join(base, "items", name + ".json")
            write_json(path, group)
            written.add(path)
        for old in os.listdir(os.path.join(base, "items")):
            if os.path.join(base, "items", old) not in written:
                os.remove(os.path.join(base, "items", old))


def resolve_ids(raw):
    by_id, _ = load_rows(raw)
    for file in item_files():
        path = os.path.join(HERE, "curated", file)
        notes = [line for line in open(path, encoding="utf-8").read().split("\n") if line.startswith("#")]
        lines = []
        for _, parts in read_items(file):
            parts[-1] = re.sub(r"\b([fbp]\d+)\b", lambda m: by_id[m.group(1)]["code"] if m.group(1) in by_id else m.group(1), parts[-1])
            lines.append("|".join(parts))
        open(path, "w", encoding="utf-8").write("\n".join(notes + lines) + "\n")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--raw", default=os.path.join(CACHE, "raw"))
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--resolve-ids", action="store_true")
    parser.add_argument("--sample", help="file with item codes, one per line: also writes prisma/master-data/sample")
    options = parser.parse_args()
    if options.resolve_ids:
        return resolve_ids(options.raw)
    categories, brands, items = build(options.raw)
    for message in warnings[:15]:
        print("warning:", message)
    for message in errors[:25]:
        print("ERROR:", message)
    if unknown:
        json.dump([{"code": code, "name": name, "row": row["code"], "url": row["image_url"]} for code, name, row in unknown],
                  open(os.path.join(CACHE, "unknown-sizes.json"), "w"), ensure_ascii=False, indent=1)
        print(f"{len(unknown)} rows still need a size read from the photo")
    variants = [v for i in items for v in i["variants"]]
    print(f"{len(items)} items, {len(variants)} variants, {sum(bool(v['barcode']) for v in variants)} barcodes, "
          f"{sum(bool(i['photo']) for i in items)} items with photo, {len(errors)} errors, {len(warnings)} warnings")
    if errors:
        sys.exit(1)
    if not options.check:
        if options.sample:
            wanted = {line.strip() for line in open(options.sample) if line.strip()}
            write_out(os.path.join(OUT, "sample"), categories, brands, [i for i in items if i["code"] in wanted])
        else:
            write_out(OUT, categories, brands, items)


main()
