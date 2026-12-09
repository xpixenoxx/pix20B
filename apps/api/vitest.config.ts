import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const currentDir = dirname(fileURLToPath(import.meta.url));

process.env["XDG_CONFIG_HOME"] ??= join(currentDir, ".wrangler", "xdg-config");
process.env["WRANGLER_LOG_PATH"] ??= join(currentDir, ".wrangler", "logs");
process.env["WRANGLER_SEND_METRICS"] ??= "false";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const coreMigrations = await readD1Migrations(
        join(currentDir, "src", "db", "migrations-core")
      );
      const opsMigrations = await readD1Migrations(
        join(currentDir, "src", "db", "migrations-ops")
      );
      const seedCoreSql = readFileSync(
        join(currentDir, "src", "db", "seed", "seed-local.sql"),
        "utf8"
      );
      const seedOpsSql = readFileSync(
        join(currentDir, "src", "db", "seed", "seed-ops-local.sql"),
        "utf8"
      );

      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            ENVIRONMENT: "test",
            DOCS_ENABLED: "true",
            CORS_ALLOWED_ORIGINS: "https://silverstore.in,http://localhost:3000",
            KEYRING_JSON: JSON.stringify({
              activeKid: "k2026_01",
              keys: {
                k2026_01:
                  "4a7f91c2e8b305d6192837465564738291a0b1c2d3e4f5061728394a5b6c7d8e",
                k2025_02:
                  "9f8e7d6c5b4a39281706f5e4d3c2b1a00f1e2d3c4b5a69788796a5b4c3d2e1f0"
              }
            }),
            STOREFRONT_REVALIDATE_SECRET:
              "test-storefront-revalidate-hmac-secret-32bytes!",
            CASHFREE_APP_ID: "cf_test_app_id",
            CASHFREE_SECRET_KEY: "cf_test_secret_key",
            CASHFREE_WEBHOOK_SECRET: "cf_test_webhook_hmac_secret_32bytes!",
            CASHFREE_ENV: "sandbox",
            RESEND_API_KEY: "re_test_key",
            RESEND_FROM_EMAIL: "orders@silverstore.in",
            INDIA_NOTIFY_API_URL: "https://notify.local.test/v1/send",
            INDIA_NOTIFY_API_KEY: "in_notify_test_key",
            INDIA_DLT_ENTITY_ID: "1101999999999999999",
            SHIPPING_WEBHOOK_SECRET: "ship_test_webhook_hmac_secret_32b!",
            TEST_CORE_MIGRATIONS: coreMigrations,
            TEST_OPS_MIGRATIONS: opsMigrations,
            TEST_SEED_CORE_SQL: seedCoreSql,
            TEST_SEED_OPS_SQL: seedOpsSql
          }
        }
      };
    })
  ],
  test: {
    maxWorkers: 2,
    setupFiles: ["./test/apply-migrations.ts"]
  }
});
