#!/usr/bin/env python3
"""Writes prisma/master-data/food-types.json: which catalog items carry the green or the brown mark.

Only the mark printed on the pack counts (Open Food Facts labels: "green dot", "vegetarian",
"non-vegetarian"). Items without one are left out; the importer then looks at certainFoodType()."""
import glob, json, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, '..', '..', 'prisma', 'master-data')
RAW = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser('~/.cache/nearcart-master-data/raw/food.jsonl')
VEG = {'en:green-dot-india', 'en:green-dot', 'en:vegetarian', 'en:vegan'}
NON_VEG = {'en:non-vegetarian', 'en:Contains egg', 'en:contains-egg'}

labels = {}
with open(RAW) as lines:
    for line in lines:
        row = json.loads(line)
        if row.get('labels_tags'):
            labels[row['code'].lstrip('0')] = set(row['labels_tags'].split(','))

# "Vegan" on a face cream is no food mark.
NOT_FOOD = {'oral-care', 'face-care', 'skin-care', 'hair-oil', 'shampoo', 'soap'}
found = {}
for path in sorted(glob.glob(os.path.join(DATA, '*', 'items', '*.json'))):
    slugs = {row['code']: row['slug'] for row in json.load(open(os.path.join(os.path.dirname(path), '..', 'categories.json')))}
    for item in json.load(open(path)):
        if slugs[item['categoryCode']] in NOT_FOOD:
            continue
        marks = set()
        for variant in item['variants']:
            marks |= labels.get((variant.get('barcode') or 'none').lstrip('0'), set())
        if marks & NON_VEG:
            # One size says veg and another non-veg: somebody typed it wrong, so nobody knows.
            if not marks & VEG:
                found[item['code']] = 'NON_VEG'
        elif marks & VEG:
            found[item['code']] = 'VEG'

with open(os.path.join(DATA, 'food-types.json'), 'w') as out:
    json.dump(dict(sorted(found.items())), out, indent=1)
    out.write('\n')
print(len(found), 'items,', sum(kind == 'NON_VEG' for kind in found.values()), 'non-veg')
