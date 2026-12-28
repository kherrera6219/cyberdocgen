import { JSDOM } from "jsdom";
import { logger } from "../utils/logger";
import { ingestionService } from "./ingestionService";
import { auditService, AuditAction } from "./auditService";
import { safeFetch } from "../middleware/egressControl";
import { URL } from "url";

const FETCH_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB

interface CrawlConfig {
  url: string;
  maxDepth: number;
  maxPages: number;
}

export class WebCrawlerService {
  /**
   * Run a simple broad crawl (Import Only)
   */
  async crawl(
    userId: string,
    organizationId: string,
    snapshotId: string,
    config: CrawlConfig,
    ipAddress: string = "unknown"
  ) {
    const { url, maxDepth = 1, maxPages = 10 } = config;
    const visited = new Set<string>();

    // Audit Start
    await auditService.logEvent({
      organizationId,
      userId,
      action: AuditAction.UPDATE,
      resourceType: "web_crawl",
      resourceId: snapshotId,
      ipAddress,
      details: { url, status: "started" },
    });

    try {
      let count = 0;
      const queue: { url: string; depth: number }[] = [{ url, depth: 0 }];
      const domain = new URL(url).hostname;

      while (queue.length > 0 && count < maxPages) {
        const current = queue.shift();
        if (!current) break;

        if (visited.has(current.url)) continue;
        visited.add(current.url);

        try {
          const html = await this.fetchPage(current.url);
          const dom = new JSDOM(html);
          let title = "Untitled Page";
          let textContent = "";
          const discoveredLinks: string[] = [];

          try {
            const doc = dom.window.document;
            title = doc.title || "Untitled Page";
            textContent = doc.body?.textContent || "";

            if (current.depth < maxDepth) {
              const links = Array.from(doc.querySelectorAll("a[href]"));
              for (const link of links) {
                const href = link.getAttribute("href");
                if (href) {
                  discoveredLinks.push(href);
                }
              }
            }
          } finally {
            dom.window.close();
          }

          // 1. Ingest content
          await ingestionService.ingestFile({
            fileName: `web_${count}_${title.replace(/[^a-z0-9]/gi, "_")}.txt`,
            file: Buffer.from(textContent),
            snapshotId,
            category: "Company Profile", // Web crawl usually for company profile
            organizationId,
            userId,
          });

          count++;

          // 2. Discover links if depth allows
          if (current.depth < maxDepth) {
            for (const href of discoveredLinks) {
              try {
                const nextUrl = new URL(href, current.url);
                // Scope check: Same Host & HTTP(S) Only
                if (
                  (nextUrl.protocol === "http:" ||
                    nextUrl.protocol === "https:") &&
                  nextUrl.hostname === domain &&
                  !visited.has(nextUrl.href)
                ) {
                  queue.push({ url: nextUrl.href, depth: current.depth + 1 });
                }
              } catch {
                logger.debug("Skipping malformed URL during crawl", {
                  href,
                  baseUrl: current.url,
                });
              }
            }
          }
        } catch (pageErr: any) {
          logger.error(`Failed to crawl ${current.url}`, {
            error: pageErr?.message || String(pageErr),
          });
        }
      }

      await auditService.logEvent({
        organizationId,
        userId,
        action: AuditAction.UPDATE,
        resourceType: "web_crawl",
        resourceId: snapshotId,
        ipAddress,
        details: { url, status: "completed", pages: count },
      });

      return { pages: count };
    } catch (error: any) {
      await auditService.logEvent({
        organizationId,
        userId,
        action: AuditAction.UPDATE,
        resourceType: "web_crawl",
        resourceId: snapshotId,
        ipAddress,
        details: {
          url,
          status: "failed",
          error: error?.message || String(error),
        },
      });
      throw error;
    }
  }

  private async fetchPage(url: string): Promise<string> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    try {
      const res = await safeFetch(
        url,
        {
          headers: {
            "User-Agent": "CyberDocGen-Crawler/1.0 (Safe; Import-Only)",
          },
          signal: controller.signal,
        },
        { strictMode: false }
      );

      if (!res.ok) {
        await res.body?.cancel?.().catch(() => undefined);
        throw new Error(`HTTP ${res.status}: ${res.statusText}`);
      }

      const contentType = res.headers?.get?.("content-type");
      if (!contentType || !contentType.includes("text/html")) {
        await res.body?.cancel?.().catch(() => undefined);
        throw new Error(
          `Invalid content-type: ${contentType}. Only text/html is supported.`
        );
      }

      const contentLengthHeader = res.headers?.get?.("content-length");
      if (contentLengthHeader) {
        const declaredSize = Number(contentLengthHeader);
        if (Number.isFinite(declaredSize) && declaredSize > MAX_RESPONSE_BYTES) {
          controller.abort();
          await res.body?.cancel?.().catch(() => undefined);
          throw new Error(
            `Response exceeds maximum allowed size of ${MAX_RESPONSE_BYTES} bytes`
          );
        }
      }

      if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let totalBytes = 0;

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;

            totalBytes += value.byteLength;
            if (totalBytes > MAX_RESPONSE_BYTES) {
              controller.abort();
              await reader.cancel().catch(() => undefined);
              throw new Error(
                `Response exceeded maximum allowed size of ${MAX_RESPONSE_BYTES} bytes`
              );
            }
            chunks.push(value);
          }
        } finally {
          reader.releaseLock();
        }

        return Buffer.concat(chunks).toString("utf8");
      }

      const text = await res.text();
      if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
        throw new Error(
          `Response exceeded maximum allowed size of ${MAX_RESPONSE_BYTES} bytes`
        );
      }
      return text;
    } catch (error: any) {
      if (error?.name === "AbortError") {
        throw new Error(`Request timed out after ${FETCH_TIMEOUT_MS / 1000}s`);
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
}

export const webCrawlerService = new WebCrawlerService();
