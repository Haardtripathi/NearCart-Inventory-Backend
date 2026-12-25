/**
 * Once, after adding "Product"."shopOnly": tobacco and alcohol that shops already listed leave
 * NearCart (they stay in the shop's stock). Shows what it would change; `--apply` changes it.
 *   npx tsx prisma/mark-not-sold-online.ts [--apply]
 */
import "dotenv/config";

import { prisma } from "../src/config/prisma";
import { notSoldOnline } from "../src/utils/notSoldOnline";

async function main() {
  const products = await prisma.product.findMany({
    where: { deletedAt: null, shopOnly: false },
    select: { id: true, name: true, organization: { select: { name: true } } },
  });
  const found = products.filter((product) => notSoldOnline(product.name));
  for (const { name, organization } of found) console.log(`${notSoldOnline(name)}  ${organization.name}: ${name}`);
  console.log(`${found.length} of ${products.length} products`);
  if (process.argv.includes("--apply") && found.length > 0) {
    const { count } = await prisma.product.updateMany({ where: { id: { in: found.map((product) => product.id) } }, data: { shopOnly: true } });
    console.log(`${count} changed`);
  }
}

main().finally(() => prisma.$disconnect());
