// @vitest-environment happy-dom
/** The question card answered in place: same hooks across the switch, and Claude's one-string answers. */
import { afterEach, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QuestionCard } from "./cards.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
afterEach(() => act(() => root?.unmount()));

it("turns into the answered record without crashing, showing a typed answer Claude stored as a string", () => {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const questions = [{ id: "q1", question: "What should Files allow?", options: [{ label: "A" }, { label: "B" }] }];
  const props = { id: "r1", questions, onRespond: () => {} };
  act(() => root!.render(createElement(QuestionCard, props)));
  expect(el.textContent).toContain("What should Files allow?");
  const answered = { answers: { "What should Files allow?": "give access to all files" } as unknown as Record<string, string[]> };
  act(() => root!.render(createElement(QuestionCard, { ...props, answered })));
  expect(el.textContent).toContain("give access to all files");
});
