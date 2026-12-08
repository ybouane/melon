/**
 * Ad and tracker blocking exceptions (macOS Browser/ContentBlocker.swift): the sites, without "www.", where nothing is
 * blocked. The engine takes the on/off switch and these (each with its "www." twin) and applies them to every profile.
 */
import type { Command } from "@melon/bridge";

const KEY = "contentBlockerExceptions";

export const siteOf = (host: string) => {
  const h = host.toLowerCase();
  return h.startsWith("www.") ? h.slice(4) : h;
};

export function blockerExceptions(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function isBlockingOn(blockAds: boolean, host: string): boolean {
  return blockAds && !blockerExceptions().includes(siteOf(host));
}

/** Blocking for one site on or off (the controls popover's row); the caller then calls `applyBlocking`. */
export function setBlockingFor(host: string, on: boolean) {
  const site = siteOf(host);
  if (!site) return;
  const set = new Set(blockerExceptions());
  if (on) set.delete(site);
  else set.add(site);
  localStorage.setItem(KEY, JSON.stringify([...set].sort()));
}

/** Pushes the switch and the exceptions to the engine. */
export function applyBlocking(send: (c: Command) => void, blockAds: boolean) {
  send({ type: "content.blocking", enabled: blockAds, exceptions: blockerExceptions().flatMap((s) => [s, `www.${s}`]) });
}
