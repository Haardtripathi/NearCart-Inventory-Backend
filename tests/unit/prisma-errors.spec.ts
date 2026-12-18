import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";

import { errorMiddleware } from "../../src/middlewares/error.middleware";
import { isForeignKeyConstraintError, isRecordNotFoundError, isUniqueConstraintError } from "../../src/utils/prismaErrors";

// What @prisma/adapter-libsql threw on the live Turso database on 2026-12-19: not a Prisma error class.
class DriverAdapterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DriverAdapterError";
    this.cause = { kind: "sqlite", extendedCode: 1, message };
  }
}
const unique = new DriverAdapterError("SQLITE_CONSTRAINT: SQLite error: UNIQUE constraint failed: AuditLog.id");
const foreign = new DriverAdapterError("SQLITE_CONSTRAINT: SQLite error: FOREIGN KEY constraint failed");
const outage = new DriverAdapterError("SERVER_ERROR: Server returned HTTP status 502");

function appThrowing(error: unknown) {
  const app = express();
  app.get("/", () => {
    throw error;
  });
  app.use(errorMiddleware);
  return request(app).get("/");
}

describe("database errors from the live database", () => {
  it("tells duplicates, broken references and outages apart", () => {
    expect([unique, foreign, outage].map(isUniqueConstraintError)).toEqual([true, false, false]);
    expect([unique, foreign, outage].map(isForeignKeyConstraintError)).toEqual([false, true, false]);
    expect(isUniqueConstraintError(Object.assign(new Error("x"), { code: "P2002" }))).toBe(true);
    expect(isRecordNotFoundError(Object.assign(new Error("x"), { code: "P2025" }))).toBe(true);
    expect([undefined, null, "UNIQUE constraint failed"].map(isUniqueConstraintError)).toEqual([false, false, false]);
  });

  it("answers 409 for a duplicate or broken reference, 500 for an outage, never the SQL text", async () => {
    for (const [error, status] of [[unique, 409], [foreign, 409], [outage, 500]] as const) {
      const response = await appThrowing(error);
      expect(response.status).toBe(status);
      expect(JSON.stringify(response.body)).not.toMatch(/SQLITE|AuditLog|SERVER_ERROR/);
    }
  });
});
