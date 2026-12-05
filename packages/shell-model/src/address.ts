/** What typed text opens: the address it names, or a search for it. */
export function resolveInput(text: string, search = "https://duckduckgo.com/?q=%s"): string {
  const input = text.trim();
  if (/^(https?|file|chrome|melon):\/\/\S+$/i.test(input) || /^about:\S*$/i.test(input) || /^data:/i.test(input))
    return input;
  const host = /^(localhost|\[[0-9a-f:]+\]|(\d{1,3}\.){3}\d{1,3}|([^\s/:?#.]+\.)+[a-z]{2,})(:\d+)?([/?#]\S*)?$/i.exec(
    input,
  );
  if (host) {
    const local = /^(localhost|127\.|\[::1\])/i.test(host[1]!);
    return (local ? "http://" : "https://") + input;
  }
  return search.replace("%s", encodeURIComponent(input));
}
