/**
 * Internationalization (i18n) & Localization Foundation (UX-H5)
 *
 * Configures i18next + react-i18next, dynamically syncs `<html lang dir>`
 * (including RTL support for Arabic/Hebrew/Persian/Urdu locales), and provides
 * centralized `Intl` date/time formatters with explicit timezone display for
 * audit consistency.
 */

import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import en from "./locales/en.json";

const RTL_LANGUAGES = new Set(["ar", "he", "fa", "ur"]);
const STORAGE_KEY = "cyberdocgen_locale";

export type DateInput = Date | string | number | null | undefined;

export function isRtlLocale(locale?: string): boolean {
  if (!locale) return false;
  const primaryTag = locale.split("-")[0].toLowerCase();
  return RTL_LANGUAGES.has(primaryTag);
}

export function syncDocumentLanguageAttributes(locale: string): void {
  if (typeof document === "undefined") return;
  const normalized = locale || "en";
  document.documentElement.lang = normalized;
  document.documentElement.dir = isRtlLocale(normalized) ? "rtl" : "ltr";
}

function detectInitialLocale(): string {
  if (typeof window !== "undefined") {
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved && saved.trim()) {
        return saved.trim();
      }
    } catch {
      // Ignore storage access errors in restricted browser contexts
    }
    if (typeof navigator !== "undefined" && navigator.language) {
      return navigator.language;
    }
  }
  return "en";
}

const initialLocale = detectInitialLocale();

if (!i18n.isInitialized) {
  void i18n.use(initReactI18next).init({
    resources: {
      en: { translation: en },
    },
    lng: initialLocale.startsWith("en") ? initialLocale : "en",
    fallbackLng: "en",
    interpolation: {
      escapeValue: false, // React escapes by default
    },
    react: {
      useSuspense: false,
    },
  });

  syncDocumentLanguageAttributes(i18n.language || initialLocale);

  i18n.on("languageChanged", (lng: string) => {
    syncDocumentLanguageAttributes(lng);
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem(STORAGE_KEY, lng);
      } catch {
        // Ignore storage write failures
      }
    }
  });
}

export function getAppLocale(): string {
  return i18n.language || initialLocale || "en";
}

export async function setAppLanguage(locale: string): Promise<void> {
  await i18n.changeLanguage(locale);
  syncDocumentLanguageAttributes(locale);
}

function toValidDate(value: DateInput): Date | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export interface LocalDateFormatOptions extends Intl.DateTimeFormatOptions {
  locale?: string;
  fallback?: string;
}

/**
 * Formats a date using `Intl.DateTimeFormat` aligned with the active app locale.
 */
export function formatLocalDate(
  value: DateInput,
  options?: LocalDateFormatOptions
): string {
  const { locale, fallback = "—", ...intlOptions } = options ?? {};
  const date = toValidDate(value);
  if (!date) return fallback;

  try {
    return new Intl.DateTimeFormat(locale || getAppLocale(), {
      year: "numeric",
      month: "short",
      day: "numeric",
      ...intlOptions,
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export interface LocalDateTimeFormatOptions extends LocalDateFormatOptions {
  showTimeZone?: boolean;
}

/**
 * Formats a date and time with explicit timezone display (default `timeZoneName: 'short'`)
 * for compliance and audit trail consistency across global teams.
 */
export function formatLocalDateTime(
  value: DateInput,
  options?: LocalDateTimeFormatOptions
): string {
  const {
    locale,
    fallback = "—",
    showTimeZone = true,
    ...intlOptions
  } = options ?? {};
  const date = toValidDate(value);
  if (!date) return fallback;

  try {
    return new Intl.DateTimeFormat(locale || getAppLocale(), {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      ...(showTimeZone ? { timeZoneName: "short" } : {}),
      ...intlOptions,
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

/**
 * Formats a timestamp relative to now (e.g., "2 days ago", "in 3 hours")
 * using `Intl.RelativeTimeFormat` with the active app locale.
 */
export function formatRelativeTime(
  value: DateInput,
  locale?: string,
  fallback = "—"
): string {
  const date = toValidDate(value);
  if (!date) return fallback;

  const diffSeconds = Math.round((date.getTime() - Date.now()) / 1000);
  const absSeconds = Math.abs(diffSeconds);

  const units: Array<{ unit: Intl.RelativeTimeFormatUnit; seconds: number }> = [
    { unit: "year", seconds: 31536000 },
    { unit: "month", seconds: 2592000 },
    { unit: "week", seconds: 604800 },
    { unit: "day", seconds: 86400 },
    { unit: "hour", seconds: 3600 },
    { unit: "minute", seconds: 60 },
    { unit: "second", seconds: 1 },
  ];

  const selected =
    units.find((u) => absSeconds >= u.seconds) ?? units[units.length - 1];
  const delta = Math.round(diffSeconds / selected.seconds);

  try {
    return new Intl.RelativeTimeFormat(locale || getAppLocale(), {
      numeric: "auto",
    }).format(delta, selected.unit);
  } catch {
    return formatLocalDate(date, { locale });
  }
}

export default i18n;
