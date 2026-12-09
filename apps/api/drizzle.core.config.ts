import { defineConfig } from "drizzle-kit";

export default defineConfig({
  out: "./src/db/migrations-core",
  schema: "./src/db/schema-core/index.ts",
  dialect: "sqlite"
});
