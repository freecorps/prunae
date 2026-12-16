import { useCallback, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { THEME_STORAGE_KEY, ThemeContext, type Theme } from "./theme-context";

function readStoredTheme(fallback: Theme): Theme {
  try {
    const stored = globalThis.localStorage?.getItem(THEME_STORAGE_KEY);
    return stored === "light" || stored === "dark" ? stored : fallback;
  } catch {
    return fallback;
  }
}

function applyTheme(theme: Theme): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.classList.toggle("dark", theme === "dark");
  root.style.colorScheme = theme;
}

function prefersReducedMotion(): boolean {
  try {
    return globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  } catch {
    return false;
  }
}

type ViewTransitionDocument = Document & { startViewTransition?: (update: () => void) => unknown };

export interface ThemeProviderProps {
  children: ReactNode;
  /** Theme used when nothing is stored yet. Prunae is dark-first. */
  defaultTheme?: Theme;
}

/**
 * Dark/light theme, persisted in `localStorage` and applied as `.dark` on `<html>`.
 *
 * A toggle crossfades the whole page through the View Transitions API (a single composited snapshot, so every surface
 * changes at once instead of each element tweening its own colors at its own pace). Browsers without it, and users who
 * prefer reduced motion, get an instant swap.
 */
export function ThemeProvider({ children, defaultTheme = "dark" }: ThemeProviderProps) {
  const [theme, setThemeState] = useState<Theme>(() => readStoredTheme(defaultTheme));

  useLayoutEffect(() => {
    applyTheme(theme);
  }, [theme]);

  const setTheme = useCallback((next: Theme) => {
    try {
      globalThis.localStorage?.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Storage can be unavailable (private mode, sandboxed iframes): the theme still applies for this session.
    }
    const doc = typeof document === "undefined" ? undefined : (document as ViewTransitionDocument);
    if (doc?.startViewTransition && !prefersReducedMotion()) {
      doc.startViewTransition(() => {
        flushSync(() => setThemeState(next));
        applyTheme(next);
      });
      return;
    }
    setThemeState(next);
  }, []);

  const toggleTheme = useCallback(() => setTheme(theme === "dark" ? "light" : "dark"), [setTheme, theme]);

  const value = useMemo(() => ({ theme, setTheme, toggleTheme }), [theme, setTheme, toggleTheme]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}
