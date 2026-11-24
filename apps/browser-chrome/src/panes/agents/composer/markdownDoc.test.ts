import { describe, expect, it } from "vitest";
import { getSchema } from "@tiptap/core";
import { Node as PMNode } from "@tiptap/pm/model";
import { schemaExtensions } from "./schema.js";
import { continueListLine, docToMarkdown, markdownToDoc, plainIndent, plainNewline } from "./markdownDoc.js";

const schema = getSchema(schemaExtensions());
const roundTrip = (md: string): string => docToMarkdown(PMNode.fromJSON(schema, markdownToDoc(md)));
const types = (md: string): string[] => (markdownToDoc(md).content ?? []).map((b) => b.type!);

describe("composer markdown round trip", () => {
  const cases: Array<[string, string]> = [
    ["empty", ""],
    ["one line", "fix the login bug"],
    ["blank lines kept", "a\n\n\nb\n"],
    ["leading spaces", "   indented text\n\ttabbed"],
    ["inline markdown stays literal", "make **this** _bold_ and `code` ~~gone~~ [link](https://x.y)"],
    ["headings", "# Title\n##  Two spaces\n###### six\n####### seven is text\n#nospace"],
    ["empty heading", "# "],
    ["quotes", "> quoted\n>tight\n> \n>  two"],
    ["bullets", "- a\n- b\n* star\n+ plus"],
    ["empty bullet", "- \n-"],
    ["ordered", "1. one\n2. two\n10) ten\n01. zero-padded\n1. 1. same"],
    ["non-sequential numbers", "1. a\n1. b\n5. c"],
    ["tasks", "- [ ] todo\n- [x] done\n- [X] upper\n* [ ] star task\n- [ ]"],
    ["nested lists", "- a\n  - b\n    - c\n  - d\n- e\n   - three-space child\n - one-space sibling"],
    ["mixed nesting", "1. step\n   - detail\n   - [ ] sub task\n2. next"],
    ["list then text", "- a\nnot a list\n\n- b"],
    ["code fence", "```ts\nconst x = 1;\n\nreturn x;\n```"],
    ["fence with no body", "```\n```"],
    ["fence with an empty line", "```\n\n```"],
    ["unclosed fence", "```py\nprint(1)"],
    ["bare unclosed fence", "```"],
    ["tilde fence, longer close", "~~~\ncode ``` inside\n~~~~"],
    ["inline triple backticks", "use ```x``` inline"],
    ["rules", "---\n***\n_ _ _\n- - -\n  ---"],
    [
      "everything",
      "# Plan\n\nDo this:\n\n1. Read `src/a.ts`\n2. Fix it\n   - carefully\n\n> note\n\n```diff\n- old\n+ new\n```\n---\n- [ ] ship",
    ],
    ["mentions and commands", "/review @src/app.ts please"],
    ["windows newlines", "a\r\nb\r\n"],
  ];
  for (const [name, md] of cases) it(name, () => expect(roundTrip(md)).toBe(md));

  it("recognizes the blocks", () => {
    expect(types("# h\n> q\n- b\n1. o\n- [ ] t\n```\nc\n```\n---\np")).toEqual([
      "heading",
      "blockquote",
      "bulletList",
      "orderedList",
      "taskList",
      "codeBlock",
      "horizontalRule",
      "paragraph",
    ]);
  });

  it("nests by indentation", () => {
    const doc = markdownToDoc("- a\n  - b");
    const item = doc.content![0]!.content![0]!;
    expect(item.content!.map((c) => c.type)).toEqual(["paragraph", "bulletList"]);
  });

  it("canonical markers for items created in the editor", () => {
    const doc = PMNode.fromJSON(schema, {
      type: "doc",
      content: [
        {
          type: "orderedList",
          attrs: { start: 3 },
          content: [
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "a" }] }] },
            {
              type: "listItem",
              content: [
                { type: "paragraph", content: [{ type: "text", text: "b" }] },
                {
                  type: "bulletList",
                  content: [
                    { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "c" }] }] },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "taskList",
          content: [
            {
              type: "taskItem",
              attrs: { checked: true },
              content: [{ type: "paragraph", content: [{ type: "text", text: "t" }] }],
            },
          ],
        },
        { type: "codeBlock", attrs: { language: "ts" }, content: [{ type: "text", text: "x" }] },
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "H" }] },
        {
          type: "paragraph",
          content: [
            { type: "chip", attrs: { source: "@src/a.ts", kind: "file" } },
            { type: "text", text: " go" },
          ],
        },
      ],
    });
    expect(docToMarkdown(doc)).toBe("3. a\n4. b\n   - c\n- [x] t\n```ts\nx\n```\n## H\n@src/a.ts go");
  });

  it("an item moved to another depth gets the canonical indent", () => {
    // Parsed at depth 0 with indent "", then nested under "a" (as Tab does): its indent follows the parent.
    const doc = PMNode.fromJSON(schema, {
      type: "doc",
      content: [
        {
          type: "bulletList",
          attrs: { marker: "-" },
          content: [
            {
              type: "listItem",
              attrs: { indent: "", depth: 0, space: " " },
              content: [
                { type: "paragraph", content: [{ type: "text", text: "a" }] },
                {
                  type: "bulletList",
                  attrs: { marker: "-" },
                  content: [
                    {
                      type: "listItem",
                      attrs: { indent: "", depth: 0, space: " " },
                      content: [{ type: "paragraph", content: [{ type: "text", text: "b" }] }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    expect(docToMarkdown(doc)).toBe("- a\n  - b");
  });
});

describe("list continuation", () => {
  it("continues bullets, numbers and tasks", () => {
    expect(continueListLine("- a")).toEqual({ prefix: "- " });
    expect(continueListLine("  * a")).toEqual({ prefix: "  * " });
    expect(continueListLine("1. a")).toEqual({ prefix: "2. " });
    expect(continueListLine("9) a")).toEqual({ prefix: "10) " });
    expect(continueListLine("09. a")).toEqual({ prefix: "10. " });
    expect(continueListLine("- [x] done")).toEqual({ prefix: "- [ ] " });
    expect(continueListLine("plain")).toBeNull();
  });
  it("lifts out of an empty item", () => {
    expect(continueListLine("- ")).toEqual({ lift: true });
    expect(continueListLine("3. ")).toEqual({ lift: true });
    expect(continueListLine("- [ ] ")).toEqual({ lift: true });
  });
  it("plain composer: Shift+Enter continues and ends lists", () => {
    expect(plainNewline("- a", 3)).toEqual({ text: "- a\n- ", caret: 6 });
    expect(plainNewline("1. a\n2. b", 9)).toEqual({ text: "1. a\n2. b\n3. ", caret: 13 });
    expect(plainNewline("- a\n- ", 6)).toEqual({ text: "- a\n", caret: 4 });
    expect(plainNewline("hello", 2)).toEqual({ text: "he\nllo", caret: 3 });
    // Mid-line in a list item: a plain newline.
    expect(plainNewline("- abc", 3)).toEqual({ text: "- a\nbc", caret: 4 });
  });
  it("plain composer: Tab nests, Shift+Tab outdents", () => {
    expect(plainIndent("- a\n- b", 7, false)).toEqual({ text: "- a\n  - b", caret: 9 });
    expect(plainIndent("- a\n  - b", 9, true)).toEqual({ text: "- a\n- b", caret: 7 });
    expect(plainIndent("text", 2, false)).toBeNull();
  });
});
