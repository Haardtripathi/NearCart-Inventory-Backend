/**
 * Goods that may be sold over a shop's counter but not through NearCart: tobacco (no home delivery,
 * no advertising) and alcohol (Gujarat is a dry state, and nobody checks an age at the door). Judged
 * by the name the shop typed, so words with an innocent use are looked at twice: "Beer Shampoo",
 * "Rum & Raisin Ice Cream", "Wine Glass".
 */
export type NotSoldOnline = "TOBACCO" | "ALCOHOL";

const TOBACCO = /\b(cigarettes?|cigg?ies|beedi(e?s)?|bidis?|tobacco|tambaku|tambakoo|gutkh?a|zarda|khaini|hookah|shisha|vapes?|marlboro|gold flake)\b/i;
const TOBACCO_INNOCENT = /\b(nicotine gum|quit|anti|tobacco[- ]free|no tobacco|case|lighter|ash ?tray|candy)\b/i;
const ALCOHOL = /\b(beers?|whisk(y|ey|ies)|vodka|rum|brandy|wines?|champagne|liquor|tequila|gin)\b/i;
const ALCOHOL_INNOCENT =
  /\b(non[- ]?alcohol(ic)?|alcohol[- ]free|zero alcohol|shampoo|conditioner|soap|face|vinegar|glass(es)?|mugs?|opener|bottle opener|cakes?|chocolates?|candy|candies|biscuits?|cookies?|ice ?cream|raisin|flavou?r(ed)?|essence|syrup|sauce|mixer|ginger beer|root beer|malt drink|gums?|yeast|batter|nuts?)\b|(?<![\d.])0(\.0)? ?%/i;
/** \b knows no Gujarati or Hindi letters. */
const LOCAL: Array<[NotSoldOnline, string[]]> = [
  ["TOBACCO", ["સિગારેટ", "બીડી", "તમાકુ", "ગુટખા", "सिगरेट", "बीड़ी", "तंबाकू", "तम्बाकू", "गुटखा"]],
  ["ALCOHOL", ["દારૂ", "બિયર", "शराब", "बीयर", "दारू"]],
];

export function notSoldOnline(name: string): NotSoldOnline | null {
  if (TOBACCO.test(name) && !TOBACCO_INNOCENT.test(name)) return "TOBACCO";
  if (ALCOHOL.test(name) && !ALCOHOL_INNOCENT.test(name)) return "ALCOHOL";
  return LOCAL.find(([, words]) => words.some((word) => name.includes(word)))?.[0] ?? null;
}
