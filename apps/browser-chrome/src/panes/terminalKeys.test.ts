import { describe, expect, it } from "vitest";
import { altArrowSequence } from "./terminalKeys.js";

const key = (k: string, mods: Partial<Record<"altKey" | "ctrlKey" | "metaKey" | "shiftKey", boolean>> = { altKey: true }) => ({
  key: k,
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  ...mods,
});

describe("alt + arrow", () => {
  it("moves by word on a Mac", () => {
    expect(altArrowSequence(key("ArrowLeft"), true)).toBe("\x1bb");
    expect(altArrowSequence(key("ArrowRight"), true)).toBe("\x1bf");
    expect(altArrowSequence(key("ArrowUp"), true)).toBeNull();
  });
  it("sends Ctrl+arrow elsewhere", () => {
    expect(altArrowSequence(key("ArrowLeft"), false)).toBe("\x1b[1;5D");
    expect(altArrowSequence(key("ArrowDown"), false)).toBe("\x1b[1;5B");
  });
  it("leaves every other combination to xterm", () => {
    expect(altArrowSequence(key("ArrowLeft", {}), true)).toBeNull();
    expect(altArrowSequence(key("ArrowLeft", { altKey: true, shiftKey: true }), true)).toBeNull();
    expect(altArrowSequence(key("b"), true)).toBeNull();
  });
});
