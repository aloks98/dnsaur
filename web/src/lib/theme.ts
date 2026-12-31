import { useSyncExternalStore } from "react";

export type Theme = "light" | "dark";

// Keep this key in sync with public/theme-boot.js.
const STORAGE_KEY = "dnsaur.theme";

// Subscribe and unsubscribe on the same MediaQueryList instance.
const darkMedia =
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)")
    : null;

function storedTheme(): Theme | null {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY);
    return value === "light" || value === "dark" ? value : null;
  } catch {
    // localStorage unavailable (private browsing, disabled storage, ...).
    return null;
  }
}

// Share one theme across all subscribers.
const listeners = new Set<() => void>();
let currentTheme: Theme = storedTheme() ?? (darkMedia?.matches ? "dark" : "light");

function apply(next: Theme): void {
  currentTheme = next;
  document.documentElement.classList.toggle("dark", next === "dark");
  listeners.forEach((listener) => listener());
}

apply(currentTheme);

// Follow OS changes until the user explicitly selects a theme.
darkMedia?.addEventListener("change", (event) => {
  if (storedTheme() !== null) return;
  const next: Theme = event.matches ? "dark" : "light";
  if (next !== currentTheme) apply(next);
});

function setTheme(next: Theme): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // localStorage unavailable; theme just won't persist across reloads.
  }
  apply(next);
}

function toggleTheme(): void {
  setTheme(currentTheme === "dark" ? "light" : "dark");
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): Theme {
  return currentTheme;
}

export function useTheme(): {
  theme: Theme;
  setTheme: (theme: Theme) => void;
  toggleTheme: () => void;
} {
  return { theme: useSyncExternalStore(subscribe, getSnapshot), setTheme, toggleTheme };
}
