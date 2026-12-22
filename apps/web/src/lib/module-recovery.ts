const reloadKey = "prunae:module-reload";

export function isModuleLoadError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS/i.test(
      error.message,
    )
  );
}

export function recoverModuleLoad(error: unknown, build: string, reload: () => void) {
  if (!isModuleLoadError(error) || !navigator.onLine) return;

  // The entry URL includes its content hash. Keep the guard across reloads of the same build.
  try {
    if (sessionStorage.getItem(reloadKey) === build) return;
    sessionStorage.setItem(reloadKey, build);
  } catch {
    // Without persistent storage we can't reliably prevent a reload loop.
    return;
  }
  reload();
}
