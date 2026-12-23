import { randomBytes } from "node:crypto";

import { Prisma } from "@prisma/client";

import type { DbClient } from "../../types/prisma";

/** An id in the shape Prisma's own cuid() gives, made here so rows can point at each other before they are saved. */
export function newRowId(): string {
  const random = Array.from(randomBytes(16), (byte) => (byte % 36).toString(36)).join("");
  return `c${Date.now().toString(36)}${random}`;
}

/** Writes a value the way Prisma's libSQL adapter stores it. */
function encodeValue(value: unknown): string | number | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString().replace("Z", "+00:00");
  if (Prisma.Decimal.isDecimal(value)) return Number(value);
  return JSON.stringify(value);
}

/**
 * Inserts all rows with ONE statement. Prisma's createMany splits at 999 values, so 200 variants
 * become 5 statements, each a round trip to the remote database made while the transaction keeps
 * every other request of this server waiting. Here the rows travel as a single JSON value.
 *
 * Database defaults are not applied to columns named in any row, so every row should name the same
 * ones, including `createdAt`/`updatedAt`. Table and column names must never come from a request.
 */
export async function insertRows<T extends object>(db: DbClient, table: Prisma.ModelName, rows: T[]) {
  if (rows.length === 0) {
    return;
  }

  const columns = Array.from(new Set(rows.flatMap((row) => Object.keys(row))));
  const values = rows.map((row) => columns.map((column) => encodeValue((row as Record<string, unknown>)[column])));

  await db.$executeRawUnsafe(
    `INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")})
     SELECT ${columns.map((_, index) => `json_extract("value", '$[${index}]')`).join(", ")} FROM json_each(?)`,
    JSON.stringify(values),
  );
}
