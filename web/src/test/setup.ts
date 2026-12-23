import "@testing-library/jest-dom";
import { afterAll, afterEach, beforeAll } from "vitest";
import { server } from "./msw-server";

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

// jsdom does not implement matchMedia.
if (typeof window.matchMedia !== "function") {
  window.matchMedia = (query: string): MediaQueryList =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList;
}

if (typeof URL.createObjectURL !== "function") {
  let n = 0;
  URL.createObjectURL = () => `blob:dnsaur/${++n}`;
  URL.revokeObjectURL = () => {};
}

// jsdom implements no navigation and no downloads, so clicking the anchor
// lib/download.ts builds raises "Not implemented: navigation to another Document" on
// the virtual console for every export.
document.addEventListener(
  "click",
  (event) => {
    const target = event.target as Element | null;
    if (target?.closest?.("a[download]")) event.preventDefault();
  },
  true,
);

// jsdom does not implement IntersectionObserver, and — having no layout — could not
// answer the question it asks.
if (typeof window.IntersectionObserver !== "function") {
  window.IntersectionObserver = class IntersectionObserver {
    constructor(private readonly callback: IntersectionObserverCallback) {}
    observe(target: Element) {
      this.callback(
        [{ target, isIntersecting: true } as IntersectionObserverEntry],
        this as unknown as globalThis.IntersectionObserver,
      );
    }
    unobserve() {}
    disconnect() {}
    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
    readonly root = null;
    readonly rootMargin = "";
    readonly thresholds = [];
  } as unknown as typeof window.IntersectionObserver;
}

// jsdom does not implement ResizeObserver. rnui's InputOTP (via the
// input-otp library) observes its container to size itself, so stub it out
// under test.
if (typeof window.ResizeObserver !== "function") {
  window.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

// jsdom does not implement elementFromPoint. input-otp polls it (to detect
// password-manager badges overlapping the input) on a timer while focused,
// which otherwise throws an unhandled "not a function" error after the
// test that focused an InputOTP has already finished.
if (typeof document.elementFromPoint !== "function") {
  document.elementFromPoint = () => null;
}

// Reject invalid colors like a real canvas so the chart tests catch bad gradients in
// jsdom.
function assertCanvasColor(_offset: number, color: string): void {
  if (typeof color === "string" && color.includes("var(")) {
    throw new SyntaxError(
      `Failed to execute 'addColorStop' on 'CanvasGradient': The value provided ('${color}') could not be parsed as a color.`,
    );
  }
}

const PAINT_PROPS = new Set(["fillStyle", "strokeStyle", "shadowColor"]);

function assertPaintValue(prop: string, value: unknown): void {
  if (PAINT_PROPS.has(prop) && typeof value === "string" && value.includes("var(")) {
    throw new SyntaxError(
      `canvas ${prop} was given an unresolved CSS custom property ('${value}'). ` +
        "Resolve tokens to concrete values before handing them to a chart.",
    );
  }
}

if (typeof HTMLCanvasElement !== "undefined") {
  const noopCanvasContext = (): CanvasRenderingContext2D => {
    const state: Record<string | symbol, unknown> = {};
    return new Proxy(state, {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (prop === "measureText") return () => ({ width: 0 });
        if (
          prop === "createLinearGradient" ||
          prop === "createRadialGradient" ||
          prop === "createPattern"
        ) {
          return () => ({ addColorStop: assertCanvasColor });
        }
        if (prop === "getImageData") return () => ({ data: new Uint8ClampedArray(4) });
        return () => undefined;
      },
      set(target, prop, value) {
        if (typeof prop === "string") assertPaintValue(prop, value);
        target[prop] = value;
        return true;
      },
    }) as unknown as CanvasRenderingContext2D;
  };

  HTMLCanvasElement.prototype.getContext = ((contextId: string) =>
    contextId === "2d"
      ? noopCanvasContext()
      : null) as typeof HTMLCanvasElement.prototype.getContext;
}

if (typeof Element !== "undefined" && typeof Element.prototype.getAnimations !== "function") {
  Element.prototype.getAnimations = () => [];
}

// jsdom does not implement Element.scrollIntoView (cmdk calls it whenever the
// command palette's active item changes, including on first mount).
if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
  Element.prototype.scrollIntoView = () => {};
}
