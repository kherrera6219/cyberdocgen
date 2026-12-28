import express, { type Express } from "express";
import fs from "fs";
import path from "path";
import { logger } from "./utils/logger";

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  logger.info(`${formattedTime} [${source}] ${message}`);
}

/**
 * Inject per-request CSP nonce (`res.locals.cspNonce`) into `<script>` tags (SEC-H05).
 */
export function injectCspNonce(html: string, nonce: string | undefined): string {
  if (!nonce) {
    return html;
  }
  const safeNonce = nonce.replace(/[^A-Za-z0-9+/=_-]/g, '');
  if (!safeNonce) {
    return html;
  }
  return html.replace(/<script(?![^>]*\bnonce=)([^>]*)>/gi, `<script nonce="${safeNonce}"$1>`);
}

export function serveStatic(app: Express) {
  const distPath = path.resolve(__dirname, "public");
  const indexHtmlPath = path.resolve(distPath, "index.html");

  if (!fs.existsSync(distPath)) {
    throw new Error(
      `Could not find the build directory: ${distPath}, make sure to build the client first`,
    );
  }

  let cachedIndexHtml: string | null = null;
  if (fs.existsSync(indexHtmlPath)) {
    cachedIndexHtml = fs.readFileSync(indexHtmlPath, "utf8");
  }

  // Serve static assets with index: false so "/" also passes through CSP nonce injection
  app.use(express.static(distPath, { index: false }));

  // Fall through to index.html with per-request CSP nonce injected into <script> tags
  app.use("*", (_req, res, next) => {
    try {
      const html = cachedIndexHtml ?? fs.readFileSync(indexHtmlPath, "utf8");
      const nonce = typeof res.locals?.cspNonce === "string" ? res.locals.cspNonce : undefined;
      const rendered = injectCspNonce(html, nonce);

      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache");
      res.status(200).send(rendered);
    } catch (err) {
      next(err);
    }
  });
}
