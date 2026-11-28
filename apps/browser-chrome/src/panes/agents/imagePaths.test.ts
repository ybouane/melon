import { describe, expect, it } from "vitest";
import { imagePathsIn, stepImagePath } from "./ui.js";

describe("imagePathsIn", () => {
  it("finds image files a reply names, not URLs, bare names or images it already shows", () => {
    const text = [
      "Saved the screenshot to `/tmp/melon/shot.png` and a copy at ~/Desktop/after.jpg.",
      "The chart is in docs/chart.svg (also see ![x](docs/shown.png)).",
      "Downloaded https://example.com/a.png; logo.png alone is too vague.",
      "Again: /tmp/melon/shot.png",
    ].join("\n");
    expect(imagePathsIn(text)).toEqual(["/tmp/melon/shot.png", "~/Desktop/after.jpg", "docs/chart.svg"]);
  });
  it("caps at 8", () => {
    expect(imagePathsIn(Array.from({ length: 12 }, (_, i) => `/tmp/a${i}.png`).join(" "))).toHaveLength(8);
  });
});

describe("stepImagePath", () => {
  it("is an image a step read or wrote", () => {
    expect(stepImagePath({ type: "file_read", payload: { path: "/tmp/a.PNG" } })).toBe("/tmp/a.PNG");
    expect(stepImagePath({ type: "file_change", payload: { path: "out/chart.svg" } })).toBe("out/chart.svg");
    expect(stepImagePath({ type: "file_read", payload: { path: "src/app.ts" } })).toBeUndefined();
    expect(stepImagePath({ type: "command_execution", payload: { path: "/tmp/a.png" } })).toBeUndefined();
  });
});
