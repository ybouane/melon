import { forwardRef, useState } from "react";
import { Icon } from "./icons.js";

const KEY = "melon.onboarded";

export const needsOnboarding = () => localStorage.getItem(KEY) === null;

const STEPS = [
  {
    title: "Welcome to Melon",
    body: "The browser built around your projects, on real Chromium. Setup takes about a minute.",
    glyph: "🍉",
  },
  {
    title: "Spaces keep work together",
    body: "A Space is a project: its own tabs, its own sign-ins and its own look. Switch with the buttons at the bottom of the sidebar, or drag a tab onto one to move it.",
    glyph: "◐",
  },
  {
    title: "Tools live next to your pages",
    body: "Open a terminal, an editor, files, git or an agent in any tab, in the folder of your Space — right beside your web pages.",
    glyph: "›_",
  },
  {
    title: "Everything starts with Ctrl+T",
    body: "Type to search, go to an address, jump to a tab or run a command. Hold Ctrl and press Tab to switch between recent tabs.",
    glyph: "⌘",
  },
  {
    title: "Your passwords stay yours",
    body: "Melon offers to save passwords and fills them in for you. They are encrypted on this computer and never leave it.",
    glyph: "🔑",
  },
] as const;

/** The first-run guide: a few cards over the whole window, shown once. */
export const Onboarding = forwardRef<HTMLDivElement, { finish(): void }>(function Onboarding({ finish }, ref) {
  const [step, setStep] = useState(0);
  const last = step === STEPS.length - 1;
  const done = () => {
    localStorage.setItem(KEY, "1");
    finish();
  };
  const current = STEPS[step]!;
  return (
    <div ref={ref} className="onboarding" role="dialog" aria-label="Welcome to Melon">
      <div className="glyph">{current.glyph}</div>
      <h1>{current.title}</h1>
      <p>{current.body}</p>
      <div className="dots">
        {STEPS.map((_, i) => (
          <span key={i} className={i === step ? "on" : undefined} />
        ))}
      </div>
      <div className="buttons">
        {step > 0 ? <button onClick={() => setStep(step - 1)}>Back</button> : <button onClick={done}>Skip</button>}
        <button className="primary" onClick={() => (last ? done() : setStep(step + 1))}>
          {last ? "Start browsing" : "Continue"}
          {!last && <Icon name="chevron.right" size={12} />}
        </button>
      </div>
    </div>
  );
});
