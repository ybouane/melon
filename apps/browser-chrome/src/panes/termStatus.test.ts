import { describe, expect, it } from "vitest";
import {
  closedPhase,
  displayCwd,
  isConsolePathTitle,
  shellLabel,
  exitSummary,
  findCountLabel,
  findFileLinks,
  footerState,
  parseGitHead,
  parseOsc7,
  resolveLinkPath,
  spaceRelative,
  statusLabel,
  statusMatches,
} from "./termStatus.js";

describe("statusLabel", () => {
  it("shows reconnecting with progress", () => {
    expect(statusLabel({ state: "reconnecting", attempt: 2, maxAttempts: 6 })).toEqual({
      text: "Reconnecting… (2/6)",
      tone: "info",
    });
  });
  it("shows an error tone when failed", () => {
    expect(statusLabel({ state: "failed", attempt: 6, maxAttempts: 6 })?.tone).toBe("error");
  });
  it("hides for connecting/connected/null", () => {
    expect(statusLabel({ state: "connected", attempt: 0, maxAttempts: 6 })).toBeNull();
    expect(statusLabel({ state: "connecting", attempt: 0, maxAttempts: 6 })).toBeNull();
    expect(statusLabel(null)).toBeNull();
  });
});

describe("statusMatches", () => {
  it("matches by terminal id or stable sid", () => {
    expect(statusMatches({ id: "a" }, "a", undefined)).toBe(true);
    expect(statusMatches({ id: "b", sid: "s" }, null, "s")).toBe(true);
    expect(statusMatches({ id: "b", sid: "x" }, "a", "s")).toBe(false);
  });
});

describe("closedPhase", () => {
  it("is an exit for a local shell, whatever the code", () => {
    expect(closedPhase({ remote: false, exitCode: 1, failed: false })).toEqual({ kind: "exited", code: 1 });
    expect(closedPhase({ remote: false, exitCode: null, failed: false })).toEqual({ kind: "exited", code: null });
    expect(closedPhase({ remote: false, exitCode: 255, failed: false })).toEqual({ kind: "exited", code: 255 });
  });
  it("is an exit when a remote shell itself ended", () => {
    expect(closedPhase({ remote: true, exitCode: 0, failed: false })).toEqual({ kind: "exited", code: 0 });
  });
  it("is a lost connection for ssh's 255, a gave-up reconnect or a code-less close", () => {
    expect(closedPhase({ remote: true, exitCode: 255, failed: false }).kind).toBe("disconnected");
    expect(closedPhase({ remote: true, exitCode: 1, failed: true }).kind).toBe("disconnected");
    expect(closedPhase({ remote: true, exitCode: null, failed: false }).kind).toBe("disconnected");
  });
});

describe("exitSummary", () => {
  it("names codes and signals", () => {
    expect(exitSummary(0)).toEqual({ text: "Exit code 0", failed: false });
    expect(exitSummary(2)).toEqual({ text: "Exit code 2", failed: true });
    expect(exitSummary(130).text).toBe("Exit code 130, interrupted");
    expect(exitSummary(null).failed).toBe(false);
  });
});

describe("footerState", () => {
  it("prefers a live reconnect over the phase", () => {
    expect(footerState({ kind: "live" }, { state: "reconnecting", attempt: 1, maxAttempts: 6 })).toEqual({
      label: "Reconnecting 1/6",
      tone: "busy",
    });
  });
  it("reports each phase", () => {
    expect(footerState({ kind: "live" }, null).tone).toBe("ok");
    expect(footerState({ kind: "exited", code: 3 }, null).label).toBe("Exited 3");
    expect(footerState({ kind: "disconnected" }, null).tone).toBe("bad");
  });
});

describe("parseOsc7", () => {
  it("reads and decodes the path", () => {
    expect(parseOsc7("file://mac.local/Users/me/my%20dir")).toBe("/Users/me/my dir");
    expect(parseOsc7("file:///tmp")).toBe("/tmp");
  });
  it("rejects anything else", () => {
    expect(parseOsc7("nonsense")).toBeNull();
  });
});

describe("parseGitHead", () => {
  it("reads a branch, keeping slashes", () => {
    expect(parseGitHead("ref: refs/heads/feat/x\n")).toBe("feat/x");
  });
  it("shortens a detached HEAD and rejects junk", () => {
    expect(parseGitHead("a".repeat(40))).toBe("aaaaaaa");
    expect(parseGitHead("what")).toBeNull();
  });
});

describe("paths", () => {
  it("shows the cwd under the Space's name, and the full path outside it", () => {
    expect(displayCwd("/w/proj/src/", "/w/proj")).toBe("proj/src");
    expect(displayCwd("/w/proj", "/w/proj")).toBe("proj");
    expect(displayCwd("/w/project2", "/w/proj")).toBe("/w/project2");
    expect(displayCwd("/w/x", null)).toBe("/w/x");
    expect(displayCwd("C:\\w\\proj", "C:\\w\\proj")).toBe("proj");
    expect(displayCwd("C:\\w\\proj\\src\\", "C:\\w\\proj")).toBe("proj\\src");
    expect(displayCwd("C:\\w\\project2", "C:\\w\\proj")).toBe("C:\\w\\project2");
    expect(shellLabel("C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")).toBe("powershell");
    expect(shellLabel("/bin/bash")).toBe("bash");
    expect(isConsolePathTitle("Administrator: C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")).toBe(true);
    expect(isConsolePathTitle("vim notes.txt")).toBe(false);
  });
  it("gives Space-relative directories", () => {
    expect(spaceRelative("/w/proj/src", "/w/proj")).toBe("src");
    expect(spaceRelative("/w/proj", "/w/proj")).toBeUndefined();
    expect(spaceRelative("/elsewhere", "/w/proj")).toBeUndefined();
  });
  it("resolves links against the cwd", () => {
    expect(resolveLinkPath("src/a.ts", "/w/proj/app", "/w/proj")).toBe("app/src/a.ts");
    expect(resolveLinkPath("../b.ts", "/w/proj/app", "/w/proj")).toBe("b.ts");
    expect(resolveLinkPath("/w/proj/c.ts", null, "/w/proj")).toBe("c.ts");
    expect(resolveLinkPath("/etc/hosts.conf", "/w/proj", "/w/proj")).toBe("/etc/hosts.conf");
    expect(resolveLinkPath("./a.ts", null, null)).toBe("a.ts");
    expect(resolveLinkPath("src\\a.ts", "C:\\w\\proj", "C:\\w\\proj")).toBe("src/a.ts");
    expect(resolveLinkPath("C:\\w\\proj\\c.ts", "C:\\tmp", "C:\\w\\proj")).toBe("c.ts");
    expect(resolveLinkPath("D:\\x\\c.ts", "C:\\w\\proj", "C:\\w\\proj")).toBe("D:/x/c.ts");
    expect(findFileLinks("at C:\\w\\proj\\a.ts:3:1").map((l) => [l.path, l.line])).toEqual([["C:\\w\\proj\\a.ts", 3]]);
    expect(findFileLinks("error:/w/a.ts:2").map((l) => l.path)).toEqual(["/w/a.ts"]);
    expect(parseOsc7("file://pc/C:/Users/me")).toBe("C:/Users/me");
  });
});

describe("findFileLinks", () => {
  it("finds paths with a line and column", () => {
    expect(findFileLinks("error in src/a.ts:12:3 here")).toEqual([{ start: 9, end: 22, path: "src/a.ts", line: 12 }]);
  });
  it("finds a bare name only with a line", () => {
    expect(findFileLinks("see a.ts:4").map((l) => l.path)).toEqual(["a.ts"]);
    expect(findFileLinks("see a.ts and v1.2.3")).toEqual([]);
  });
  it("leaves URLs and emails to others", () => {
    expect(findFileLinks("https://github.com/foo/bar.js:10")).toEqual([]);
    expect(findFileLinks("me@host.com:22")).toEqual([]);
  });
});

describe("findCountLabel", () => {
  it("covers each count", () => {
    expect(findCountLabel("", null)).toBe("");
    expect(findCountLabel("x", { resultIndex: 0, resultCount: 0 })).toBe("No results");
    expect(findCountLabel("x", { resultIndex: 2, resultCount: 9 })).toBe("3 of 9");
    expect(findCountLabel("x", { resultIndex: -1, resultCount: 1000 })).toBe("1000+");
  });
});
