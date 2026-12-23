require("dotenv/config");
const { createClient } = require("@libsql/client");

const legacyAssignments = `
  "status" IN ('READY', 'OUT_FOR_DELIVERY')
  AND "assignedDriverId" IS NOT NULL
  AND ("assignmentPhotosRequired" IS NULL OR "assignmentPackageProofRequired" IS NULL)
`;

function readPolicy(name) {
  const value = process.argv.find((arg) => arg.startsWith(`--${name}=`))?.split("=")[1];
  if (value !== "true" && value !== "false") throw new Error(`Specify the existing policy as --${name}=true or --${name}=false.`);
  return value === "true" ? 1 : 0;
}

async function main() {
  const photos = readPolicy("photos");
  const packages = readPolicy("package-proof");
  const url = process.env.DATABASE_URL;
  const apply = process.argv.includes("--apply");
  if (!url || !/^(file:|libsql:\/\/|https:\/\/)/i.test(url)) throw new Error("Set a supported DATABASE_URL.");
  const client = createClient({ url, authToken: process.env.DATABASE_AUTH_TOKEN || undefined });
  try {
    if (!apply) {
      const result = await client.execute(`SELECT COUNT(*) AS count FROM "SalesOrder" WHERE ${legacyAssignments}`);
      console.log(`${result.rows[0].count} active assignments need a proof policy. Preview only.`);
      return;
    }
    const result = await client.execute({
      sql: `UPDATE "SalesOrder"
        SET "assignmentPhotosRequired" = COALESCE("assignmentPhotosRequired", ?),
            "assignmentPackageProofRequired" = COALESCE("assignmentPackageProofRequired", ?)
        WHERE ${legacyAssignments}`,
      args: [photos, packages],
    });
    console.log(`Saved the existing proof policy on ${result.rowsAffected} active assignments.`);
  } finally {
    client.close();
  }
}

main().catch((error) => {
  console.error("Could not backfill assignment proof policy:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
