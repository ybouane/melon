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
