import crypto from 'crypto';

/**
 * Constant-time string comparison using crypto.timingSafeEqual.
 * Avoids timing side-channels when comparing API keys, CSRF tokens,
 * HMAC signatures, OAuth state values, or IPC tokens.
 */
export function safeCompareStrings(a: string | undefined | null, b: string | undefined | null): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') {
    return false;
  }

  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');

  if (bufA.length !== bufB.length) {
    // Perform a dummy constant-time comparison against self to avoid length-timing leaks
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }

  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Constant-time hex digest comparison.
 */
export function safeCompareHex(expectedHex: string | undefined | null, providedHex: string | undefined | null): boolean {
  if (typeof expectedHex !== 'string' || typeof providedHex !== 'string') {
    return false;
  }
  if (!expectedHex || !providedHex || expectedHex.length !== providedHex.length) {
    return false;
  }
  if (!/^[a-fA-F0-9]+$/.test(expectedHex) || !/^[a-fA-F0-9]+$/.test(providedHex)) {
    return false;
  }

  try {
    const bufA = Buffer.from(expectedHex, 'hex');
    const bufB = Buffer.from(providedHex, 'hex');
    if (bufA.length !== bufB.length || bufA.length === 0) {
      return false;
    }
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

/**
 * Constant-time buffer comparison.
 */
export function safeCompareBuffers(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) {
    crypto.timingSafeEqual(a, a);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}
