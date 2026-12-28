import { defineConfig } from "drizzle-kit";
import path from "path";
import os from "os";

const deploymentMode = (process.env.DEPLOYMENT_MODE || "").toLowerCase();
const databaseUrl = process.env.DATABASE_URL?.trim();
const useCloudPostgres = Boolean(databaseUrl) && deploymentMode !== "local";

const localAppData = process.env.LOCALAPPDATA?.trim();
const pgDataDir = process.env.LOCAL_DATA_PATH?.trim()
  ? path.resolve(process.env.LOCAL_DATA_PATH.trim(), "pgdata")
  : localAppData
    ? path.resolve(localAppData, "CyberDocGen", "pgdata")
    : path.resolve(os.homedir(), ".cyberdocgen", "pgdata");

export default defineConfig({
  out: useCloudPostgres ? "./server/migrations/postgres" : "./server/migrations/pglite",
  schema: "./shared/schema.ts",
  dialect: "postgresql",
  dbCredentials: {
    url: useCloudPostgres ? databaseUrl! : `file:${pgDataDir}`,
  },
});
