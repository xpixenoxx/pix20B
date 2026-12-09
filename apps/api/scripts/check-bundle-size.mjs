import { execFileSync } from "node:child_process";
import console from "node:console";
import { readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { gzipSync } from "node:zlib";

const MAX_GZIP_BYTES = 150 * 1024; // 150 KB hard budget
const outDir = join(process.cwd(), "dist");

rmSync(outDir, { recursive: true, force: true });

const wranglerBin = join(
  process.cwd(),
  "node_modules",
  "wrangler",
  "bin",
  "wrangler.js"
);

execFileSync(
  process.execPath,
  [wranglerBin, "deploy", "--dry-run", "--outdir=dist"],
  {
    stdio: "inherit",
    env: {
      ...process.env,
      XDG_CONFIG_HOME: join(process.cwd(), ".wrangler", "xdg-config"),
      WRANGLER_LOG_PATH: join(process.cwd(), ".wrangler", "logs"),
      WRANGLER_SEND_METRICS: "false"
    }
  }
);

const files = readdirSync(outDir).filter(
  (f) => f.endsWith(".js") || f.endsWith(".mjs")
);

if (files.length === 0) {
  console.error("ERROR: No bundled JS output found in dist/");
  process.exit(1);
}

let totalRawBytes = 0;
let totalGzipBytes = 0;

for (const file of files) {
  const fullPath = join(outDir, file);
  const raw = readFileSync(fullPath);
  const gz = gzipSync(raw, { level: 9 });
  totalRawBytes += statSync(fullPath).size;
  totalGzipBytes += gz.byteLength;
}

const rawKb = (totalRawBytes / 1024).toFixed(2);
const gzipKb = (totalGzipBytes / 1024).toFixed(2);

console.log(
  `Bundle Size Report: Raw = ${rawKb} KB | Gzipped = ${gzipKb} KB (Budget: < 150.00 KB)`
);

if (totalGzipBytes >= MAX_GZIP_BYTES) {
  console.error(
    `BUNDLE BUDGET EXCEEDED: ${gzipKb} KB >= 150.00 KB gzipped limit!`
  );
  process.exit(1);
}
