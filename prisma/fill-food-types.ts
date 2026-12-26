/**
 * Once, after adding "Product"."foodType" and running import-master-data.ts: marks the products shops
 * already have as veg or non-veg, from the catalog item they came from or where it is certain anyway.
 * Never changes a mark that is there. Shows what it would do; `--apply` does it.
 *   npx tsx prisma/fill-food-types.ts [--apply]
 */
import "dotenv/config";

import { prisma } from "../src/config/prisma";
import { certainFoodType } from "../src/utils/foodType";
import { getMasterFoodType } from "../src/utils/masterCatalog";

async function main() {
  const products = await prisma.product.findMany({
    where: { deletedAt: null, foodType: null },
    select: { id: true, name: true, category: { select: { slug: true } }, masterCatalogItem: { select: { metadata: true } } },
  });
  const found = { VEG: [] as string[], NON_VEG: [] as string[] };
  for (const product of products) {
    const kind = getMasterFoodType(product.masterCatalogItem?.metadata) ?? certainFoodType(product.name, product.category?.slug);
    if (kind === "VEG" || kind === "NON_VEG") found[kind].push(product.id);
    if (kind === "NON_VEG") console.log(`non-veg: ${product.name}`);
  }
  console.log(`${products.length} without a mark: ${found.VEG.length} veg, ${found.NON_VEG.length} non-veg, the rest stay as they are`);
  if (!process.argv.includes("--apply")) return;
  for (const [foodType, ids] of Object.entries(found)) {
    for (let i = 0; i < ids.length; i += 200) {
      await prisma.product.updateMany({ where: { id: { in: ids.slice(i, i + 200) }, foodType: null }, data: { foodType } });
    }
  }
  console.log("done");
}

main().finally(() => prisma.$disconnect());
