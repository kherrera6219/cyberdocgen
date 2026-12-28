/**
 * Accessibility Utilities
 *
 * Helper functions for managing focus, keyboard navigation, and other
 * accessibility features throughout the application.
 */

import { logger } from './logger';

/**
 * Focus Management
 *
 * Utilities for programmatically managing focus in accessible ways
 */

/**
 * Sets focus on an element by ID with error handling
 */
export function focusElementById(id: string): boolean {
  const element = document.getElementById(id);
  if (element) {
    element.focus();
    return true;
  }
  logger.warn(`Cannot focus element: #${id} not found`);
  return false;
}

/**
 * Sets focus on the first focusable element within a container
 */
export function focusFirstElement(container: HTMLElement): boolean {
  const focusable = getFocusableElements(container);
  if (focusable.length > 0) {
    focusable[0].focus();
    return true;
  }
  return false;
}

/**
 * Gets all focusable elements within a container
 */
export function getFocusableElements(container: HTMLElement = document.body): HTMLElement[] {
  const selector = [
    'a[href]',
    'button:not([disabled])',
    'textarea:not([disabled])',
    'input:not([disabled])',
    'select:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  return Array.from(container.querySelectorAll<HTMLElement>(selector));
}

/**
 * Traps focus within a container (useful for modals)
 */
export function trapFocus(container: HTMLElement): () => void {
  const focusable = getFocusableElements(container);
  if (focusable.length === 0) return () => {};

  const firstElement = focusable[0];
  const lastElement = focusable[focusable.length - 1];

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Tab') return;

    if (e.shiftKey) {
      // Shift + Tab
      if (document.activeElement === firstElement) {
        e.preventDefault();
        lastElement.focus();
      }
    } else {
      // Tab
      if (document.activeElement === lastElement) {
        e.preventDefault();
        firstElement.focus();
      }
    }
  };

  container.addEventListener('keydown', handleKeyDown);

  // Return cleanup function
  return () => {
    container.removeEventListener('keydown', handleKeyDown);
  };
}

/**
 * Keyboard Navigation
 *
 * Utilities for handling keyboard interactions
 */

/**
 * Checks if a key event is an activation key (Enter or Space)
 */
export function isActivationKey(event: KeyboardEvent): boolean {
  return event.key === 'Enter' || event.key === ' ';
}

/**
 * Handles activation key press (prevents default for Space to avoid scrolling)
 */
export function handleActivationKey(
  event: KeyboardEvent,
  callback: () => void
): void {
  if (isActivationKey(event)) {
    event.preventDefault();
    callback();
  }
}

/**
 * Arrow key navigation for lists and menus
 */
export function handleArrowNavigation(
  event: KeyboardEvent,
  elements: HTMLElement[],
  currentIndex: number,
  options: {
    wrap?: boolean;
    horizontal?: boolean;
  } = {}
): number {
  const { wrap = true, horizontal = false } = options;
  const upKey = horizontal ? 'ArrowLeft' : 'ArrowUp';
  const downKey = horizontal ? 'ArrowRight' : 'ArrowDown';

  let newIndex = currentIndex;

  if (event.key === downKey) {
    event.preventDefault();
    newIndex = currentIndex + 1;
    if (newIndex >= elements.length) {
      newIndex = wrap ? 0 : elements.length - 1;
    }
  } else if (event.key === upKey) {
    event.preventDefault();
    newIndex = currentIndex - 1;
    if (newIndex < 0) {
      newIndex = wrap ? elements.length - 1 : 0;
    }
  } else if (event.key === 'Home') {
    event.preventDefault();
    newIndex = 0;
  } else if (event.key === 'End') {
    event.preventDefault();
    newIndex = elements.length - 1;
  }

  if (newIndex !== currentIndex && elements[newIndex]) {
    elements[newIndex].focus();
  }

  return newIndex;
}

/**
 * Screen Reader Announcements
 *
 * Utilities for making announcements to screen readers
 */

let announcer: HTMLDivElement | null = null;

/**
 * Initializes the screen reader announcer element
 */
function getAnnouncer(): HTMLDivElement {
  if (!announcer) {
    announcer = document.createElement('div');
    announcer.setAttribute('role', 'status');
    announcer.setAttribute('aria-live', 'polite');
    announcer.setAttribute('aria-atomic', 'true');
    announcer.className = 'sr-only';
    announcer.style.cssText = `
      position: absolute;
      left: -10000px;
      width: 1px;
      height: 1px;
      overflow: hidden;
    `;
    document.body.appendChild(announcer);
  }
  return announcer;
}

/**
 * Announces a message to screen readers
 */
export function announce(message: string, priority: 'polite' | 'assertive' = 'polite'): void {
  const announcer = getAnnouncer();
  announcer.setAttribute('aria-live', priority);

  // Clear and set new message
  announcer.textContent = '';
  setTimeout(() => {
    announcer.textContent = message;
  }, 100);
}

/**
 * ARIA Utilities
 *
 * Helpers for managing ARIA attributes
 */

/**
 * Generates a unique ID for ARIA relationships
 */
let idCounter = 0;
export function generateId(prefix: string = 'a11y'): string {
  return `${prefix}-${Date.now()}-${++idCounter}`;
}

/**
 * Checks if reduced motion is preferred
 */
export function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Checks if high contrast is preferred
 */
export function prefersHighContrast(): boolean {
  return window.matchMedia('(prefers-contrast: high)').matches;
}

/**
 * Color Contrast
 *
 * Utilities for ensuring adequate color contrast
 */

/**
 * Calculates relative luminance of a color
 * @see https://www.w3.org/WAI/GL/wiki/Relative_luminance
 */
function getLuminance(r: number, g: number, b: number): number {
  const [rs, gs, bs] = [r, g, b].map(c => {
    c = c / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs;
}

const NAMED_RGB_COLORS: Record<string, [number, number, number]> = {
  black: [0, 0, 0],
  white: [255, 255, 255],
  red: [255, 0, 0],
  green: [0, 128, 0],
  blue: [0, 0, 255],
  yellow: [255, 255, 0],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
  orange: [255, 165, 0],
  purple: [128, 0, 128],
  navy: [0, 0, 128],
  teal: [0, 128, 128],
};

function hslToRgb(h: number, sPercent: number, lPercent: number): [number, number, number] {
  const hNorm = (((h % 360) + 360) % 360) / 360;
  const s = Math.max(0, Math.min(100, sPercent)) / 100;
  const l = Math.max(0, Math.min(100, lPercent)) / 100;

  if (s === 0) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }

  const hue2rgb = (p: number, q: number, t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };

  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [
    Math.round(hue2rgb(p, q, hNorm + 1 / 3) * 255),
    Math.round(hue2rgb(p, q, hNorm) * 255),
    Math.round(hue2rgb(p, q, hNorm - 1 / 3) * 255),
  ];
}

function parseColorToRgb(color: string): [number, number, number] | null {
  if (!color || typeof color !== 'string') return null;
  const normalized = color.trim().toLowerCase();

  if (NAMED_RGB_COLORS[normalized]) {
    return NAMED_RGB_COLORS[normalized];
  }

  // Hex: #RGB, #RGBA, #RRGGBB, #RRGGBBAA
  if (normalized.startsWith('#')) {
    const hex = normalized.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : [r, g, b];
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : [r, g, b];
    }
    return null;
  }

  // rgb(r, g, b) / rgba(r, g, b, a) / rgb(r g b / a)
  if (normalized.startsWith('rgb(') || normalized.startsWith('rgba(')) {
    const inner = normalized.slice(normalized.indexOf('(') + 1, normalized.lastIndexOf(')'));
    const parts = inner.split(/[\s,/]+/).filter(Boolean);
    if (parts.length >= 3) {
      const r = Number(parts[0]);
      const g = Number(parts[1]);
      const b = Number(parts[2]);
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
        return [
          Math.max(0, Math.min(255, Math.round(r))),
          Math.max(0, Math.min(255, Math.round(g))),
          Math.max(0, Math.min(255, Math.round(b))),
        ];
      }
    }
    return null;
  }

  // hsl(h, s%, l%) / hsla(h, s%, l%, a) / hsl(h s% l%)
  if (normalized.startsWith('hsl(') || normalized.startsWith('hsla(')) {
    const inner = normalized.slice(normalized.indexOf('(') + 1, normalized.lastIndexOf(')'));
    const parts = inner.split(/[\s,/]+/).filter(Boolean);
    if (parts.length >= 3 && parts[1].endsWith('%') && parts[2].endsWith('%')) {
      const h = Number(parts[0]);
      const s = Number(parts[1].slice(0, -1));
      const l = Number(parts[2].slice(0, -1));
      if (!Number.isNaN(h) && !Number.isNaN(s) && !Number.isNaN(l)) {
        return hslToRgb(h, s, l);
      }
    }
    return null;
  }

  return null;
}

/**
 * Calculates WCAG 2.1 contrast ratio between two CSS colors (1 to 21)
 * @see https://www.w3.org/WAI/GL/wiki/Contrast_ratio
 */
export function getContrastRatio(color1: string, color2: string): number {
  const rgb1 = parseColorToRgb(color1);
  const rgb2 = parseColorToRgb(color2);
  if (!rgb1 || !rgb2) {
    return 1;
  }

  const l1 = getLuminance(rgb1[0], rgb1[1], rgb1[2]);
  const l2 = getLuminance(rgb2[0], rgb2[1], rgb2[2]);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);

  return Number(((lighter + 0.05) / (darker + 0.05)).toFixed(2));
}

/**
 * Checks if contrast ratio meets WCAG AA standards
 */
export function meetsContrastAA(
  foreground: string,
  background: string,
  isLargeText: boolean = false
): boolean {
  const ratio = getContrastRatio(foreground, background);
  return ratio >= (isLargeText ? 3 : 4.5);
}

/**
 * Checks if contrast ratio meets WCAG AAA standards
 */
export function meetsContrastAAA(
  foreground: string,
  background: string,
  isLargeText: boolean = false
): boolean {
  const ratio = getContrastRatio(foreground, background);
  return ratio >= (isLargeText ? 4.5 : 7);
}
