/**
 * The composer's document schema: real blocks (headings, quotes, lists, task lists, code blocks, rules) with literal
 * markdown inside them. Blocks remember how they were written (the marker, the spaces, the fence) so the serializer
 * gives back exactly the markdown that was typed or pasted; blocks made in the editor get canonical markers.
 *
 * Configuration follows T3's `createComposerExtensions` (`ComposerPromptEditorTiptap.tsx`): no marks (inline markdown
 * is styled by decorations, plugins.ts), no links, no gap/drop cursors, and input rules for the markdown typing rules.
 */
import {
  InputRule,
  Node,
  mergeAttributes,
  nodeInputRule,
  textblockTypeInputRule,
  wrappingInputRule,
  type AnyExtension,
} from "@tiptap/core";
import { Document } from "@tiptap/extension-document";
import { Paragraph } from "@tiptap/extension-paragraph";
import { Text } from "@tiptap/extension-text";
import { Heading } from "@tiptap/extension-heading";
import { Blockquote } from "@tiptap/extension-blockquote";
import { CodeBlock } from "@tiptap/extension-code-block";
import { HorizontalRule } from "@tiptap/extension-horizontal-rule";
import { BulletList, ListItem, ListKeymap, OrderedList, TaskItem, TaskList } from "@tiptap/extension-list";

const attr = (def: unknown) => ({ default: def, rendered: false });

/** List items keep their written indent and spacing (exact round trips); `depth` says where that indent was right. */
const itemAttrs = {
  // A split makes a new item: its number is the previous one's plus one, not a copy.
  num: { default: null, rendered: false, keepOnSplit: false },
  space: attr(null),
  indent: attr(null),
  depth: attr(null),
};

const NESTED = "paragraph (bulletList | orderedList | taskList)*";

export const ComposerParagraph = Paragraph.extend({ selectable: false });

export const ComposerHeading = Heading.extend({
  addAttributes() {
    return { ...this.parent?.(), space: attr(" ") };
  },
}).configure({ levels: [1, 2, 3, 4, 5, 6] });

export const ComposerBlockquote = Blockquote.extend({
  content: "paragraph+",
  addAttributes() {
    return { prefix: attr("> ") };
  },
});

export const ComposerBulletList = BulletList.extend({
  addAttributes() {
    return { marker: attr("-") };
  },
  addInputRules() {
    return [wrappingInputRule({ find: /^\s*([-+*])\s$/, type: this.type, getAttributes: (m) => ({ marker: m[1] }) })];
  },
});

export const ComposerOrderedList = OrderedList.extend({
  addAttributes() {
    return { ...this.parent?.(), delim: attr(".") };
  },
  addInputRules() {
    return [
      wrappingInputRule({
        find: /^(\d{1,9})([.)])\s$/,
        type: this.type,
        getAttributes: (m) => ({ start: Number(m[1]), delim: m[2] }),
        joinPredicate: (m, node) => node.childCount + (node.attrs.start as number) === Number(m[1]),
      }),
    ];
  },
});

export const ComposerListItem = ListItem.extend({
  content: NESTED,
  addAttributes() {
    return itemAttrs;
  },
  // Enter sends; the composer's key handler owns Enter / Shift+Enter / Tab (keys.ts).
  addKeyboardShortcuts() {
    return {};
  },
});

export const ComposerTaskList = TaskList.extend({
  addAttributes() {
    return { marker: attr("-") };
  },
});

export const ComposerTaskItem = TaskItem.extend({
  content: NESTED,
  addAttributes() {
    return {
      ...this.parent?.(),
      ...itemAttrs,
      box: { default: null, rendered: false, keepOnSplit: false },
      markerSpace: attr(null),
    };
  },
  addKeyboardShortcuts() {
    return {};
  },
  addInputRules() {
    // "[ ] " at the start of a line, or "- [ ] " in one go.
    return [
      wrappingInputRule({
        find: /^\s*(?:[-*+]\s)?\[([ xX])\]\s$/,
        type: this.type,
        getAttributes: (m) => ({ checked: m[1] !== " ", box: m[1] === "X" ? "[X]" : null }),
      }),
    ];
  },
}).configure({ nested: true });

export const ComposerCodeBlock = CodeBlock.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      /** The opening fence line as written ("```ts"), the closing one (null = unclosed), and a fence with no lines. */
      fence: attr(null),
      close: attr("```"),
      noBody: attr(false),
    };
  },
  renderHTML({ node, HTMLAttributes }) {
    const lang = typeof node.attrs.language === "string" ? node.attrs.language : "";
    return [
      "pre",
      mergeAttributes(HTMLAttributes, lang ? { "data-lang": lang } : {}),
      ["code", lang ? { class: `language-${lang}` } : {}, 0],
    ];
  },
  addInputRules() {
    return [
      textblockTypeInputRule({
        find: /^(`{3,}|~{3,})([\w+#.-]*)\s$/,
        type: this.type,
        getAttributes: (m) => ({ language: m[2] || null, fence: `${m[1]}${m[2]}`, close: m[1] }),
      }),
    ];
  },
}).configure({ exitOnTripleEnter: false, exitOnArrowDown: true, defaultLanguage: null, enableTabIndentation: false });

export const ComposerHorizontalRule = HorizontalRule.extend({
  addAttributes() {
    return { source: attr("---") };
  },
  addInputRules() {
    return [
      nodeInputRule({
        find: /^(?:---|___\s|\*\*\*\s)$/,
        type: this.type,
        getAttributes: (m) => ({ source: m[0].trim() }),
      }),
    ];
  },
});

/** An inline chip: an @file mention or a /command. Serialized as its `source` text. */
export const ComposerChip = Node.create({
  name: "chip",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return { source: { default: "" }, kind: { default: "file" }, label: { default: "" } };
  },
  parseHTML() {
    return [{ tag: "span[data-chip]" }];
  },
  renderHTML({ node, HTMLAttributes }) {
    const label = (node.attrs.label as string) || (node.attrs.source as string);
    return [
      "span",
      mergeAttributes(HTMLAttributes, {
        "data-chip": node.attrs.kind,
        class: `cmp-chip cmp-chip--${node.attrs.kind}`,
        title: node.attrs.source,
        contenteditable: "false",
      }),
      label,
    ];
  },
  renderText({ node }) {
    return node.attrs.source as string;
  },
});

/** Everything that defines the schema (the tests build the schema from this alone). */
export function schemaExtensions(): AnyExtension[] {
  return [
    Document,
    ComposerParagraph,
    Text,
    ComposerHeading,
    ComposerBlockquote,
    ComposerBulletList,
    ComposerOrderedList,
    ComposerListItem,
    ComposerTaskList,
    ComposerTaskItem,
    ComposerCodeBlock,
    ComposerHorizontalRule,
    ComposerChip,
    ListKeymap.configure({
      listTypes: [
        { itemName: "listItem", wrapperNames: ["bulletList", "orderedList"] },
        { itemName: "taskItem", wrapperNames: ["taskList"] },
      ],
    }),
  ];
}

export { InputRule };
