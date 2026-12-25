import type * as redis from "../../src/config/redis";

/** The few commands these codes use, kept in memory. */
export function fakeRedis() {
  const rows = new Map<string, string>();
  return {
    rows,
    client: {
      status: "ready",
      get: async (key: string) => rows.get(key) ?? null,
      set: async (key: string, value: string) => (rows.set(key, value), "OK" as const),
      del: async (key: string) => Number(rows.delete(key)),
      ttl: async () => 60,
      call: async () => null,
      setIfNotExists: async (key: string, value: string) => (rows.has(key) ? false : (rows.set(key, value), true)),
      eval: async (_script: string, [key]: string[], [hash, max]: (string | number)[]) => {
        const raw = rows.get(key!);
        if (!raw) return "EXPIRED";
        const record = JSON.parse(raw);
        if (record.attempts >= Number(max)) return rows.delete(key!), "TOO_MANY_ATTEMPTS";
        if (record.codeHash === hash) return rows.delete(key!), "MATCH";
        rows.set(key!, JSON.stringify({ ...record, attempts: record.attempts + 1 }));
        return "MISMATCH";
      },
      connect: async () => undefined,
      quit: async () => undefined,
    } as unknown as redis.AppRedisClient,
  };
}
