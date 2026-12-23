/** Handing a fetched file to the browser as a download. */

/**
 * Saves `blob` under `filename`, via the one mechanism that works without a server
 * round trip: an anchor carrying the `download` attribute.
 */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

/**
 * The filename a response asked to be saved under, from its `Content-Disposition`,
 * falling back to `fallback` when the header is absent or unparseable.
 */
export function filenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;

  const extended = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/i.exec(header);
  if (extended?.[1]) {
    try {
      const decoded = basename(decodeURIComponent(extended[1].trim()));
      if (decoded) return decoded;
    } catch {
      /* a malformed percent-escape falls through to `filename` below */
    }
  }

  const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(header);
  const raw = plain?.[2] ?? plain?.[1];
  const name = raw ? basename(raw.trim()) : "";
  return name || fallback;
}

function basename(value: string): string {
  return value.split(/[\\/]/).pop() ?? "";
}
