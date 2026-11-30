// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { keepInUrl, urlParam } from "./toolUrl.js";

describe("keepInUrl: a tool page's state in its tab's URL", () => {
  it("sets and clears keys in place, never adds history, never writes the shell's keys", () => {
    history.replaceState(null, "", "/?tool=files&spaceId=s1");
    const n = history.length;
    keepInUrl({ dir: "src/app", sel: "src/app/a.ts", spaceId: "other" });
    expect(urlParam("dir")).toBe("src/app");
    expect(urlParam("sel")).toBe("src/app/a.ts");
    expect(urlParam("spaceId")).toBe("s1");
    keepInUrl({ sel: null, line: 42 });
    expect(urlParam("sel")).toBeNull();
    expect(urlParam("line")).toBe("42");
    expect(urlParam("tool")).toBe("files");
    expect(history.length).toBe(n);
  });
});
