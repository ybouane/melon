/**
 * Uploaded Space icons, as macOS's SpaceIcons (SpaceEditor.swift:9-30): a 128x128 PNG kept under the id in `img:<id>`.
 * Here the PNG lives in the shell's local storage, so it stays on this computer.
 */
import { useEffect, useState } from "react";

const PREFIX = "melon.spaceIcon.";
const SIDE = 128;
const listeners = new Set<() => void>();

export const isImageIcon = (icon?: string | null): icon is string => !!icon && icon.startsWith("img:");

/** The data URL of an uploaded icon, or undefined when this computer doesn't have its file. */
export function imageIconURL(icon?: string | null): string | undefined {
  if (!isImageIcon(icon)) return undefined;
  try {
    return localStorage.getItem(PREFIX + icon.slice(4)) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Scales a picked image to 128x128 (stretched to fill, as the Mac draws it) and keeps it; resolves to the `img:` token. */
export async function storeImageIcon(file: Blob): Promise<string | undefined> {
  const bitmap = await createImageBitmap(file).catch(() => undefined);
  if (!bitmap) return undefined;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = SIDE;
  const ctx = canvas.getContext("2d");
  if (!ctx) return undefined;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, 0, 0, SIDE, SIDE);
  const id = crypto.randomUUID();
  try {
    localStorage.setItem(PREFIX + id, canvas.toDataURL("image/png"));
  } catch {
    return undefined;
  }
  listeners.forEach((l) => l());
  return `img:${id}`;
}

/** A Space's icon as an image (undefined for an emoji or a missing file); redraws when a new one is stored. */
export function useImageIcon(icon?: string | null): string | undefined {
  const [, tick] = useState(0);
  useEffect(() => {
    const l = () => tick((n) => n + 1);
    listeners.add(l);
    return () => void listeners.delete(l);
  }, []);
  return imageIconURL(icon);
}
