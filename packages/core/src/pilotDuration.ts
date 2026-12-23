/** Pilot fixture for intent verification and CI failure analysis. Do not merge. */
export function pilotDuration(ms: number): string {
  if (ms < 0) throw new RangeError("negative duration");
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes: string = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}
