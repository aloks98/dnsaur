/** The API uses zero for events that have never occurred. */
export function relativeTime(epochMs: number): string {
  if (!epochMs) return "never";
  const diffSec = Math.max(0, Math.floor((Date.now() - epochMs) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h ago`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay}d ago`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

/**
 * A forward-looking duration as `1h 14m` / `42m` / `2d 6h` — how long until a
 * secondary zone's next scheduled transfer.
 */
export function formatDuration(ms: number): string {
  const totalMin = Math.floor(Math.max(0, ms) / 60_000);
  if (totalMin < 1) return "under a minute";
  if (totalMin < 60) return `${totalMin}m`;
  const totalHour = Math.floor(totalMin / 60);
  if (totalHour < 24) {
    const minutes = totalMin % 60;
    return minutes === 0 ? `${totalHour}h` : `${totalHour}h ${minutes}m`;
  }
  const days = Math.floor(totalHour / 24);
  const hours = totalHour % 24;
  return hours === 0 ? `${days}d` : `${days}d ${hours}h`;
}

/** Clamp at zero while waiting for the status poll to confirm expiry. */
export function formatCountdown(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}
