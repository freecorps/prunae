import { afterEach, expect, it, vi } from "vite-plus/test";
import { isModuleLoadError, recoverModuleLoad } from "../src/lib/module-recovery";

const stale = new TypeError("Failed to fetch dynamically imported module: /assets/costs-models-view-old.js");

afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.removeItem("prunae:module-reload");
});

it("reloads once per entry build even across repeated preload failures", () => {
  const reload = vi.fn();
  recoverModuleLoad(stale, "/assets/index-old.js", reload);
  recoverModuleLoad(stale, "/assets/index-old.js", reload);
  expect(reload).toHaveBeenCalledTimes(1);
  recoverModuleLoad(stale, "/assets/index-new.js", reload);
  expect(reload).toHaveBeenCalledTimes(2);
});

it("leaves evaluation errors, offline failures and blocked storage to the error boundary", () => {
  const reload = vi.fn();
  recoverModuleLoad(new Error("Invalid configuration"), "entry", reload);
  vi.stubGlobal("navigator", { onLine: false });
  recoverModuleLoad(stale, "entry", reload);
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("sessionStorage", {
    getItem: () => null,
    setItem: () => {
      throw new Error("Storage blocked");
    },
  });
  recoverModuleLoad(stale, "entry", reload);
  expect(reload).not.toHaveBeenCalled();
});

it.each([
  "Importing a module script failed.",
  "error loading dynamically imported module: /assets/chat.js",
  "Unable to preload CSS for /assets/chat.css",
])("recognizes %s", (message) => {
  expect(isModuleLoadError(new Error(message))).toBe(true);
});
