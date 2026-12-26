/**
 * The veg / non-veg mark, when it is certain without looking at the pack. A wrong green dot is far
 * worse than none, so anything else stays unmarked until the shop says.
 */
export type FoodType = "VEG" | "NON_VEG";

const NON_VEG = /\b(eggs?|anda|ande|chicken|mutton|fish|prawns?|shrimps?|crab|tuna|salmon|meat|lamb|pork|bacon|ham|salami|sausages?|pepperoni|keema|kheema)\b/i;
/** "Chicken Masala" is a spice mix with a green dot; "Eggless Cake" and "Egg Tray" say it themselves. */
const NON_VEG_INNOCENT = /\b(masala|masale|eggless|egg[- ]free|without egg|veg|soya|mock|plant[- ]based|tray|beater|whisk|boiler|cutter|cutlery|dog|cat|puppy|kitten|pedigree|whiskas)\b/i;
/** \b knows no Gujarati or Hindi letters. */
const NON_VEG_LOCAL = ["ઈંડા", "ઇંડા", "ચિકન", "મટન", "માછલી", "अंडा", "अंडे", "अण्डे", "चिकन", "मटन", "मछली"];
const INNOCENT_LOCAL = ["મસાલા", "मसाला", "મસાલો"];

/** Categories of our catalog (shops have the same slugs) that hold nothing but vegetarian food. */
const VEG_CATEGORIES = new Set([
  "vegetables", "leafy-vegetables", "fruits", "fruits-vegetables",
  "atta", "rice", "dal", "poha-sooji-millets", "staples", "salt", "sugar", "whole-spices", "spices",
  "edible-oil", "cooking-oil", "vanaspati", "ghee", "milk", "curd", "paneer", "dry-fruits", "seeds", "tea", "coffee", "water", "papad",
  "masala", "flavoured-milk", "juices", "soft-drinks", "sharbat", "popcorn", "honey",
]);

export function certainFoodType(name: string, categorySlug?: string | null): FoodType | null {
  const innocent = NON_VEG_INNOCENT.test(name) || INNOCENT_LOCAL.some((word) => name.includes(word));
  const named = NON_VEG.test(name) || NON_VEG_LOCAL.some((word) => name.includes(word));
  if (named) return innocent ? null : "NON_VEG";
  return categorySlug && VEG_CATEGORIES.has(categorySlug) ? "VEG" : null;
}
