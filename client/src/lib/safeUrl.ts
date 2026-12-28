/**
 * Safe External URL Validation & Navigation Utility (SEC-M10)
 *
 * Ensures all external links opened via window.open validate protocol
 * (https: / http: only) and enforce noopener,noreferrer to prevent
 * javascript: URI execution and reverse tabnabbing.
 */

const ALLOWED_PROTOCOLS = new Set(["https:", "http:"]);

/**
 * Validates that a URL string resolves to an http: or https: URL.
 * Rejects javascript:, data:, vbscript:, file:, and malformed URLs.
 */
export function isSafeExternalUrl(url: string | null | undefined): boolean {
  if (!url || typeof url !== "string") {
    return false;
  }

  const trimmed = url.trim();
  if (!trimmed) {
    return false;
  }

  try {
    const base =
      typeof window !== "undefined" && window.location?.origin
        ? window.location.origin
        : "https://localhost";
    const parsed = new URL(trimmed, base);
    return ALLOWED_PROTOCOLS.has(parsed.protocol);
  } catch {
    return false;
  }
}

/**
 * Safely opens an external or download URL in a new browsing context
 * with strict protocol validation and `noopener,noreferrer`.
 */
export function openExternalUrl(url: string | null | undefined): boolean {
  if (!isSafeExternalUrl(url)) {
    return false;
  }

  const base =
    typeof window !== "undefined" && window.location?.origin
      ? window.location.origin
      : "https://localhost";
  const parsed = new URL(url!.trim(), base);
  window.open(parsed.toString(), "_blank", "noopener,noreferrer");
  return true;
}
