import { useSyncExternalStore } from "react";

/** `matchMedia` as state. Without `matchMedia` (tests, SSR) it reports `fallback`. */
export function useMediaQuery(query: string, fallback = true): boolean {
  return useSyncExternalStore(
    (onChange) => {
      if (typeof window === "undefined" || !window.matchMedia) return () => {};
      const media = window.matchMedia(query);
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    },
    () => (typeof window === "undefined" || !window.matchMedia ? fallback : window.matchMedia(query).matches),
    () => fallback,
  );
}
