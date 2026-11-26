/**
 * Shell highlighting for agent conversations. Commands are what agents show most, and highlight.js's bash grammar marks
 * little of a typical one (`git log --oneline | head`: no command names, no flags). This tokenizer colours what reads a
 * command line: the command words (also after `|`, `&&`, `;`, `$(` and `sudo`), flags, strings, variables, `VAR=value`
 * assignments, operators and comments. It returns HTML with highlight.js's class names, so the same theme styles it.
 */
const escapeHtml = (t: string): string => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const KEYWORDS = new Set([
  "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "until", "case", "esac", "function", "select",
  "time", "return", "break", "continue", "exit", "local", "export", "readonly", "declare", "unset", "set", "source",
]);
/** Words after which the next word is still a command (`sudo rm`, `env FOO=1 node`, `time make`). */
const PREFIXES = new Set(["sudo", "env", "time", "exec", "nohup", "xargs", "command", "builtin", "nice", "timeout", "watch"]);

const span = (cls: string, text: string): string => `<span class="${cls}">${escapeHtml(text)}</span>`;

export function highlightShell(src: string): string {
  let out = "";
  let i = 0;
  let expectCommand = true;
  const n = src.length;
  while (i < n) {
    const c = src[i]!;
    // Line breaks and continuations: a new line starts a new command.
    if (c === "\n") {
      // A line ending in `\` continues the same command.
      const continued = /\\[ \t]*$/.test(src.slice(src.lastIndexOf("\n", i - 1) + 1, i));
      out += "\n";
      i++;
      if (!continued) expectCommand = true;
      continue;
    }
    if (c === " " || c === "\t") {
      let j = i;
      while (j < n && (src[j] === " " || src[j] === "\t")) j++;
      out += src.slice(i, j);
      i = j;
      continue;
    }
    // A comment: `#` at a word start.
    if (c === "#" && (i === 0 || /\s/.test(src[i - 1]!))) {
      const j = src.indexOf("\n", i);
      const end = j < 0 ? n : j;
      out += span("hljs-comment", src.slice(i, end));
      i = end;
      continue;
    }
    // A prompt (`$ ` at a line start, as in a copied session).
    if (c === "$" && src[i + 1] === " " && (i === 0 || src[i - 1] === "\n")) {
      out += span("hljs-meta", "$ ");
      i += 2;
      expectCommand = true;
      continue;
    }
    // Operators: pipes, lists, redirections, subshells.
    const op = /^(\|\||&&|;;|\|&|\||;|&|>>|>&|&>|<<<|<<|>|<|\$\(|\(|\)|`)/.exec(src.slice(i))?.[0];
    if (op && !(op === "<" && /\d/.test(src[i + 1] ?? ""))) {
      out += span("hljs-keyword", op);
      i += op.length;
      if (["||", "&&", ";", ";;", "|", "|&", "&", "$(", "(", "`"].includes(op)) expectCommand = true;
      continue;
    }
    // Strings (double quotes keep their variables coloured).
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < n && src[j] !== c) j += src[j] === "\\" && c === '"' ? 2 : 1;
      const lit = src.slice(i, Math.min(j + 1, n));
      out +=
        c === '"'
          ? `<span class="hljs-string">${escapeHtml(lit).replace(/\$(\{[^}]*\}|[A-Za-z_][A-Za-z0-9_]*|[0-9@#?$!*-])/g, (v) => `<span class="hljs-variable">${v}</span>`)}</span>`
          : span("hljs-string", lit);
      i = Math.min(j + 1, n);
      expectCommand = false;
      continue;
    }
    // Variables.
    const v = /^\$(\{[^}]*\}|[A-Za-z_][A-Za-z0-9_]*|[0-9@#?$!*-])/.exec(src.slice(i))?.[0];
    if (v) {
      out += span("hljs-variable", v);
      i += v.length;
      expectCommand = false;
      continue;
    }
    // A word (up to whitespace or an operator/quote).
    let j = i;
    while (j < n && !/[\s|&;<>()`'"]/.test(src[j]!) && !(src[j] === "$" && j > i)) j++;
    if (j === i) {
      out += escapeHtml(c);
      i++;
      continue;
    }
    const word = src.slice(i, j);
    const assign = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(word);
    if (expectCommand && assign) {
      // `FOO=bar cmd`: the assignment, then still a command.
      out += span("hljs-attr", assign[1]!) + span("hljs-keyword", "=") + escapeHtml(word.slice(assign[0].length));
    } else if (expectCommand && KEYWORDS.has(word)) {
      out += span("hljs-keyword", word);
      expectCommand = !["in"].includes(word);
    } else if (expectCommand) {
      out += span("hljs-title function_", word);
      expectCommand = PREFIXES.has(word);
    } else if (/^--?[A-Za-z0-9]/.test(word)) {
      const eq = word.indexOf("=");
      out += eq > 0 ? span("hljs-attr", word.slice(0, eq)) + escapeHtml(word.slice(eq)) : span("hljs-attr", word);
    } else if (/^-?\d+(\.\d+)?$/.test(word)) {
      out += span("hljs-number", word);
    } else {
      out += escapeHtml(word);
    }
    i = j;
  }
  return out;
}

/** Fence names that mean a shell. */
export const SHELL_LANGS = new Set(["bash", "sh", "shell", "zsh", "console", "terminal", "shellsession", "shell-session", "fish", "ksh"]);

const COMMON_COMMANDS =
  /^(\$ )?(sudo |env |[A-Z_][A-Z0-9_]*=\S+ )*(git|gh|npm|npx|pnpm|yarn|bun|bunx|deno|node|tsx|cd|ls|ll|cat|less|head|tail|echo|printf|curl|wget|brew|pip3?|python3?|uv|pipx|poetry|ruby|gem|bundle|cargo|rustup|go|java|mvn|gradle|docker|docker-compose|kubectl|helm|terraform|make|cmake|swift|xcodebuild|xcrun|ssh|scp|rsync|rm|mv|cp|mkdir|rmdir|touch|chmod|chown|ln|grep|rg|sed|awk|find|fd|xargs|export|source|open|tar|zip|unzip|gzip|kill|pkill|ps|top|which|whereis|man|tree|wc|sort|uniq|cut|tr|diff|patch|jq|yq|launchctl|defaults|codesign|sqlite3|psql|mysql|redis-cli|systemctl|journalctl|apt|apt-get|dnf|yum|pacman|vim|nano|code|claude|codex)\b/;

/** An unlabeled fence that reads as shell: its first line is a prompt or a common command. */
export function looksLikeShell(src: string): boolean {
  const first = src.split("\n").find((l) => l.trim() && !l.trim().startsWith("#"))?.trim() ?? "";
  return COMMON_COMMANDS.test(first);
}
