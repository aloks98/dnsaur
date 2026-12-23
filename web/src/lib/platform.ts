/** Match shortcut labels to the platform's modifier key. */
const APPLE_PLATFORM = /mac|iphone|ipad|ipod/i;

function isApplePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return APPLE_PLATFORM.test(navigator.platform || navigator.userAgent);
}

/** The command palette's shortcut, spelled for this platform. */
export function paletteShortcut(): string {
  return isApplePlatform() ? "⌘K" : "Ctrl+K";
}
