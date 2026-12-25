/**
 * Roughly how heavy an order is, read from the pack sizes in the names ("5 kg", "6 x 200 ml",
 * "750 ml"). Only for choosing a vehicle and telling the driver what to expect, never for money.
 */
const UNSIZED_ITEM_KG = 0.5;
const SIZE = /(?:(\d+)\s*[x×*]\s*)?(\d+(?:\.\d+)?)\s*(kgs?|kilo|grams?|gms?|g|ml|litres?|liters?|ltrs?|l)\b/i;
const PACK_OF = /pack of (\d+)/i;

export function packWeightKg(name: string): number | null {
  const match = SIZE.exec(name);
  if (!match) return null;
  const small = /^(g|ml)/i.test(match[3]!);
  const count = Number(match[1] ?? PACK_OF.exec(name)?.[1] ?? 1);
  return (count * Number(match[2])) / (small ? 1000 : 1);
}

export function estimateWeightKg(
  items: Array<{ productNameSnapshot: string; variantNameSnapshot: string; quantity: unknown }>,
): number {
  const total = items.reduce((sum, item) => {
    const each = packWeightKg(item.variantNameSnapshot) ?? packWeightKg(item.productNameSnapshot) ?? UNSIZED_ITEM_KG;
    return sum + each * Number(item.quantity);
  }, 0);
  return Math.round(total * 10) / 10;
}
