import { matchQuick, quickLink, QUICK_KINDS, quickWord, type Quick, type QuickKind } from "@melon/shell-model";
import { useState } from "react";
import { QUICK_COMMANDS } from "./CommandBar.js";
import { saveQuick, useQuick } from "./quick.js";
import { Card, Field, Popup, Row, Section, SoftButton } from "./settingsKit.js";
import type { Space } from "./spaces.js";

const KINDS: Record<QuickKind, string> = { link: "Website", command: "Command", space: "Space", text: "Text" };

/** Settings ▸ Shortcuts ▸ Your own words: what a word typed in the command bar does. */
export function QuickSettings({ spaces }: { spaces: readonly Space[] }) {
  const list = useQuick();
  const [word, setWord] = useState("");
  const [kind, setKind] = useState<QuickKind>("link");
  const [value, setValue] = useState("");
  const choices =
    kind === "command"
      ? QUICK_COMMANDS.map((c) => ({ id: c.kind as string, title: c.title }))
      : kind === "space"
        ? spaces.map((s) => ({ id: s.id, title: s.name }))
        : undefined;
  const chosen = choices ? (choices.some((c) => c.id === value) ? value : (choices[0]?.id ?? "")) : value.trim();
  const usable = quickWord(word);
  const problem = !word.trim()
    ? undefined
    : !usable
      ? "Use one short word: letters, numbers, - or _. “task”, “remind”, “note” and “ask” are taken."
      : matchQuick(usable, list)
        ? `“${usable}” is already in use. Remove it first.`
        : kind === "link" && chosen && !quickLink(chosen)
          ? "That isn't a website's address."
          : undefined;
  const add = () => {
    if (!usable || !chosen || problem) return;
    saveQuick([...list, { word: usable, kind, value: chosen }]);
    setWord("");
    setValue("");
  };
  const about = (q: Quick) =>
    q.kind === "command"
      ? (QUICK_COMMANDS.find((c) => c.kind === q.value)?.title ?? q.value)
      : q.kind === "space"
        ? (spaces.find((s) => s.id === q.value)?.name ?? "A Space that was deleted")
        : q.value.replace(/\s+/g, " ").slice(0, 80);

  return (
    <Section
      title="Your own words"
      footer={
        problem ??
        "Type a word in the command bar to open a website, run a command, go to a Space or copy a text. In an address, %s stands for what you type after the word. Kept on this computer as plain text, so don't save passwords here."
      }
    >
      <Card>
        {list.map((q) => (
          <Row key={q.word} title={q.word} detail={`${KINDS[q.kind]}: ${about(q)}`}>
            <SoftButton onClick={() => saveQuick(list.filter((x) => x !== q))}>Remove</SoftButton>
          </Row>
        ))}
        <Row title="Add a word">
          <Field label="Word" placeholder="gh" value={word} set={setWord} width={80} />
          <Popup
            label="What it does"
            options={QUICK_KINDS.map((k) => ({ id: k, title: KINDS[k] }))}
            value={kind}
            set={(k) => (setKind(k), setValue(""))}
          />
          {choices ? (
            <Popup label={KINDS[kind]} options={choices} value={chosen} set={(v) => setValue(String(v))} />
          ) : (
            <Field
              label={KINDS[kind]}
              placeholder={kind === "link" ? "github.com/search?q=%s" : "The text to copy"}
              value={value}
              set={setValue}
              width={200}
            />
          )}
          <SoftButton disabled={!usable || !chosen || !!problem} onClick={add}>
            Add
          </SoftButton>
        </Row>
      </Card>
    </Section>
  );
}
