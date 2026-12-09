import { readFile } from "node:fs/promises";
import process from "node:process";
import {
  authenticateOpsStaff,
  runCatalogueCsvImport,
  runIbjaRateLock
} from "./ops-importer";

export * from "./ops-importer";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0];

  const getFlag = (prefix: string): string | undefined => {
    const found = argv.find((a) => a.startsWith(`${prefix}=`));
    return found ? found.slice(prefix.length + 1) : undefined;
  };

  const baseUrl =
    getFlag("--api-url") ??
    process.env["OPS_API_URL"] ??
    "http://127.0.0.1:8787";

  const resolveToken = async (): Promise<string> => {
    const envToken = process.env["OPS_ACCESS_TOKEN"];
    if (envToken) {
      return envToken;
    }
    const email = process.env["OPS_STAFF_EMAIL"];
    const password = process.env["OPS_STAFF_PASSWORD"];
    if (!email || !password) {
      throw new Error(
        "Set OPS_ACCESS_TOKEN or both OPS_STAFF_EMAIL and OPS_STAFF_PASSWORD"
      );
    }
    return authenticateOpsStaff({ baseUrl, email, password });
  };

  if (command === "import-csv") {
    const filePath = getFlag("--file");
    if (!filePath) {
      throw new Error(
        "Usage: ops-cli.ts import-csv --file=<path.csv> [--dry-run] [--api-url=...]"
      );
    }
    const dryRun = argv.includes("--dry-run");
    const csvText = await readFile(filePath, "utf8");
    const accessToken = dryRun ? undefined : await resolveToken();
    const summary = await runCatalogueCsvImport({
      csvText,
      baseUrl,
      accessToken,
      dryRun
    });
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (command === "ibja-lock") {
    const paiseStr = getFlag("--silver999-paise");
    if (!paiseStr) {
      throw new Error(
        "Usage: ops-cli.ts ibja-lock --silver999-paise=<int> [--ttl-minutes=240]"
      );
    }
    const ttlStr = getFlag("--ttl-minutes");
    const accessToken = await resolveToken();
    const result = await runIbjaRateLock({
      baseUrl,
      accessToken,
      silver999PaisePerGram: Number.parseInt(paiseStr, 10),
      ...(ttlStr ? { ttlMinutes: Number.parseInt(ttlStr, 10) } : {})
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(
    "Commands:\n  import-csv --file=<path.csv> [--dry-run] [--api-url=http://127.0.0.1:8787]\n  ibja-lock --silver999-paise=<int> [--ttl-minutes=240]"
  );
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
