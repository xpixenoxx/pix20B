import { defineConfig } from "drizzle-kit";

export default defineConfig({
  out: "./src/db/migrations-ops",
  schema: "./src/db/schema-ops/index.ts",
  dialect: "sqlite"
});
