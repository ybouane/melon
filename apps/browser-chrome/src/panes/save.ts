/**
 * Saving for the studios (screenshot · recording): a normal browser download, so it follows Melon's download settings
 * (straight to Downloads, or asking where, as the user chose there) and shows in the downloads list.
 */
export function downloadBlob(blob: Blob, filename: string): void {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

/** "2026-12-08-16-08-01": the local time, for a saved file's name (an ISO string would be UTC: 5 hours off here). */
export function fileStamp(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}
