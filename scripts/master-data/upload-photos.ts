/**
 * Puts the ~400 px copies of the master data photos on our own image host (Cloudinary) and records the new
 * addresses in prisma/master-data/hosted-photos.json, which prisma/import-master-data.ts uses.
 *
 *   npx tsx scripts/master-data/upload-photos.ts                 # dry run: says what would be sent, sends nothing
 *   npx tsx scripts/master-data/upload-photos.ts --upload        # sends; needs CLOUDINARY_CLOUD_NAME, _API_KEY, _API_SECRET
 *   options: --photos <folder>  (default ~/.cache/nearcart-master-data/photos)   --limit <n>
 *
 * Make the copies first with scripts/master-data/photos.py. Safe to run again: photos already hosted are skipped.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

type Photo = { url: string } | null;
type Item = { code: string; photo: Photo; variants: { code: string; photo: Photo }[] };

const args = process.argv.slice(2);
const option = (name: string, fallback: string) => (args.includes(name) ? args[args.indexOf(name) + 1] ?? fallback : fallback);
const upload = args.includes("--upload");
const photosDir = path.resolve(option("--photos", path.join(homedir(), ".cache", "nearcart-master-data", "photos")));
const limit = Number(option("--limit", "Infinity"));
const dataDir = path.join(__dirname, "..", "..", "prisma", "master-data");
const hostedFile = path.join(dataDir, "hosted-photos.json");

/** Key -> the address the photo came from. Key: the item code, or `<item code>--<size code>` for a size's own photo. */
function wantedPhotos() {
  const wanted = new Map<string, string>();
  for (const industry of readdirSync(dataDir, { withFileTypes: true })) {
    const folder = path.join(dataDir, industry.name, "items");
    if (!industry.isDirectory() || industry.name === "sample" || !existsSync(folder)) continue;
    for (const file of readdirSync(folder).filter((name) => name.endsWith(".json"))) {
      for (const item of JSON.parse(readFileSync(path.join(folder, file), "utf8")) as Item[]) {
        if (item.photo) wanted.set(item.code, item.photo.url);
        for (const variant of item.variants) {
          if (variant.photo && variant.photo.url !== item.photo?.url) wanted.set(`${item.code}--${variant.code}`, variant.photo.url);
        }
      }
    }
  }
  return wanted;
}

async function main() {
  const hosted: Record<string, { originalUrl: string; url: string }> = existsSync(hostedFile) ? JSON.parse(readFileSync(hostedFile, "utf8")) : {};
  const waiting: { key: string; originalUrl: string; file: string }[] = [];
  const missing: string[] = [];
  let done = 0;
  const wanted = wantedPhotos();
  for (const [key, originalUrl] of wanted) {
    const file = path.join(photosDir, `${key}.jpg`);
    if (hosted[key]?.originalUrl === originalUrl) done += 1;
    // the .url file next to a copy says which photo it is a copy of; an old copy must not be sent
    else if (existsSync(file) && existsSync(`${file}.url`) && readFileSync(`${file}.url`, "utf8") === originalUrl) waiting.push({ key, originalUrl, file });
    else missing.push(key);
  }
  console.log(`${wanted.size} photos in the master data: ${done} already hosted, ${waiting.length} to send, ${missing.length} without a local copy`);
  if (missing.length) console.log(`  no copy: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? " ..." : ""} (run photos.py download)`);
  if (!upload) return console.log("Dry run, nothing was sent. Add --upload to send.");

  const { CLOUDINARY_CLOUD_NAME: cloud_name, CLOUDINARY_API_KEY: api_key, CLOUDINARY_API_SECRET: api_secret } = process.env;
  if (!cloud_name || !api_key || !api_secret) throw new Error("Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET");
  const { v2: cloudinary } = await import("cloudinary");
  cloudinary.config({ cloud_name, api_key, api_secret, secure: true });
  const folder = `${process.env.CLOUDINARY_UPLOAD_FOLDER || "nearcart-inventory"}/master-catalog`;
  const save = () => writeFileSync(hostedFile, `${JSON.stringify(Object.fromEntries(Object.entries(hosted).sort(([a], [b]) => (a < b ? -1 : 1))), null, 1)}\n`);

  const queue = waiting.slice(0, limit);
  const total = queue.length;
  let sent = 0;
  let failed = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      try {
        const result = await cloudinary.uploader.upload(job.file, { folder, public_id: job.key, overwrite: true, resource_type: "image" });
        hosted[job.key] = { originalUrl: job.originalUrl, url: result.secure_url };
        sent += 1;
        if (sent % 50 === 0) {
          save();
          console.log(`${sent}/${total}`);
        }
      } catch (error) {
        failed += 1;
        console.error(`${job.key}: ${error instanceof Error ? error.message : JSON.stringify(error)}`);
        // wrong keys or no network: no use trying the other thousands
        if (failed >= 20 && failed > sent) queue.length = 0;
      }
    }
  }));
  save();
  console.log(`${sent} sent, ${failed} failed. Addresses are in ${path.relative(process.cwd(), hostedFile)}`);
  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
