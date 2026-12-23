/**
 * "This tool is in the middle of long work" (an export, captions): Melon reads `window.__melonBusy` and, when the person
 * clicks away from the tool's Little Melon window, keeps it working in a background tab instead of closing it.
 */
let jobs = 0;

/** Mark a job as running; call the returned function (once) when it ends. */
export function holdBusy(): () => void {
  const w = window as unknown as { __melonBusy?: boolean };
  jobs++;
  w.__melonBusy = true;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    w.__melonBusy = --jobs > 0;
  };
}
