import dotenv from "dotenv";
import { getRuntimeConfig } from "./runtime";

if (process.env.NODE_ENV !== "production") {
  dotenv.config();
}

/**
 * Compatibility configuration facade delegating to `runtime.ts` and validated environment variables.
 * Contains zero hardcoded cryptographic secrets (CFG-02, CFG-07).
 */
export const config = {
  get env(): string {
    return process.env.NODE_ENV || "development";
  },
  get isProduction(): boolean {
    return (process.env.NODE_ENV || "development") === "production";
  },
  get isDevelopment(): boolean {
    return (process.env.NODE_ENV || "development") === "development";
  },
  get isTest(): boolean {
    return process.env.NODE_ENV === "test";
  },
  get port(): number {
    return getRuntimeConfig().server.port;
  },
  get database() {
    return {
      url: getRuntimeConfig().database.connection,
      type: getRuntimeConfig().database.type,
    };
  },
  get session() {
    const secret = process.env.SESSION_SECRET?.trim();
    if (!secret && this.isProduction && getRuntimeConfig().mode === "cloud") {
      throw new Error("SESSION_SECRET must be configured in cloud production");
    }
    return {
      secret: secret || "",
    };
  },
  get cors() {
    const origins = process.env.ALLOWED_ORIGINS
      ? process.env.ALLOWED_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean)
      : this.isProduction
        ? []
        : ["http://localhost:5000", "http://127.0.0.1:5000"];
    return { origin: origins };
  },
  get redis() {
    return {
      url: process.env.REDIS_URL,
    };
  },
  get storage() {
    const runtime = getRuntimeConfig();
    return {
      provider: runtime.storage.type === "cloud" ? "gcs" : "local",
      bucket: runtime.storage.bucket || process.env.STORAGE_BUCKET,
      region: process.env.STORAGE_REGION,
      basePath: runtime.storage.basePath,
    };
  },
  get ai() {
    return {
      openaiKey: process.env.OPENAI_API_KEY,
      anthropicKey: process.env.ANTHROPIC_API_KEY,
      googleKey: process.env.GOOGLE_GENERATIVE_AI_KEY || process.env.GEMINI_API_KEY,
    };
  },
};
