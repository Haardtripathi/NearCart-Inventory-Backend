# Master data

Items a neighbourhood shop can pick from: categories, brands, items, sizes, barcodes, photos, and names in English, Hindi and Gujarati.

| Path | What it is |
|---|---|
| `<industry>/categories.json`, `brands.json`, `items/*.json` | What the importer reads. Written by `build.py`: do not edit by hand |
| `sample/` | A few items in the same format, for tests |
| `hosted-photos.json` | Photo addresses on our own image host. Written by `upload-photos.ts`; missing until the first upload |
| `../../scripts/master-data/curated/` | The lists people edit: names, categories, brands, sizes, chosen photos |

## Import

```sh
npx tsx prisma/import-master-data.ts                  # dry run: counts only
npx tsx prisma/import-master-data.ts --apply          # writes; safe to run again
```

- Rows are matched by `code`. Shop products point at these rows, so never change a `code`.
- Nothing is deleted. `--deactivate-missing` hides master data rows that are no longer in the files.
- A database that is not a local file needs `--allow-remote`. It also needs hosted photos, or `--allow-source-photos`.

## Change the data

```sh
python3 -I scripts/master-data/build.py --check       # reads the lists, reports problems, writes nothing
python3 -I scripts/master-data/build.py               # writes the JSON files
python3 -I scripts/master-data/photos.py download     # makes ~400 px copies in ~/.cache/nearcart-master-data/photos
python3 -I scripts/master-data/photos.py sheets --out DIR   # contact sheets, to check photos by eye
npx tsx scripts/master-data/upload-photos.ts          # dry run; --upload sends the copies
```

`build.py` needs the source files in `~/.cache/nearcart-master-data/raw`. They are not in git.

## Sources and licences

Every item and size names its source and licence in `source`, and every photo has its author, licence and page in `photo`.

| Source | Data | Photos |
|---|---|---|
| Open Food Facts, Open Beauty Facts, Open Products Facts | ODbL 1.0 | CC BY-SA 3.0 |
| Wikimedia Commons | - | CC0, public domain, CC BY or CC BY-SA, as named on each photo |
| Written by us (names, categories, loose goods, usual sizes) | ours | - |

- Show the credit where a photo is used, or on one credits page that lists them.
- ODbL: whoever publishes a database built from this data must offer that database under ODbL too.
- `attributes.sizeNote` marks a usual pack size that was not read from a pack. Those sizes have no barcode.
- `taxCode` is a suggestion for each category. An accountant should check it.
- Prices are left empty: the sources have none we can trust.
