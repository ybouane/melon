// Writes packages/i18n/keys/web.json (docs/I18N.md): the English keys of the web tools, the Windows/Linux shell UI and
// its C++. Run from the repository root: node packages/i18n/scripts/web-keys.cjs
const fs = require("fs"), path = require("path"), { execSync } = require("child_process");
const root = path.resolve(__dirname, "../../..");
const ts = require(require.resolve("typescript", { paths: [root + "/apps/shell-ui"] }));
const list = (dir, match) => fs.readdirSync(path.join(root, dir), { recursive: true }).map(String).filter((f) => match.test(f)).map((f) => path.join(dir, f));
const keys = new Map();
const add = (k) => keys.set(typeof k === "string" ? k : k.other, k);
const literal = (x) => (x && (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) ? x.text : undefined);

for (const file of [...list("apps/browser-chrome/src", /\.tsx?$/), ...list("apps/shell-ui/src", /\.tsx?$/)].filter((f) => !/\.test\./.test(f))) {
  const source = ts.createSourceFile(file, fs.readFileSync(path.join(root, file), "utf8"), ts.ScriptTarget.Latest, true);
  (function visit(n) {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
      const [name, args] = [n.expression.text, n.arguments];
      if (["t", "tr", "rich"].includes(name)) {
        (function each(x) {
          if (!x) return;
          if (ts.isParenthesizedExpression(x)) each(x.expression);
          else if (ts.isConditionalExpression(x)) (each(x.whenTrue), each(x.whenFalse));
          else if (literal(x) !== undefined) add(literal(x));
        })(args[0]);
      }
      if (name === "tn" && literal(args[1]) !== undefined && literal(args[2]) !== undefined) add({ one: literal(args[1]), other: literal(args[2]) });
    }
    ts.forEachChild(n, visit);
  })(source);
}
for (const file of list("engine/overlay/melon/desktop_shell", /\.cc$/)) {
  for (const m of fs.readFileSync(path.join(root, file), "utf8").matchAll(/\bTr(?:Utf8)?\("((?:[^"\\]|\\.)*)"\)/g)) add(JSON.parse(`"${m[1]}"`));
}
// Looked up by a value at run time: shortcut groups and emoji groups.
for (const k of ["Tabs", "Windows", "Spaces", "Page", "View", "Melon", "History", "Developer", "Help", "Recent", "Results"]) add(k);
for (const g of JSON.parse(fs.readFileSync(root + "/apps/browser-chrome/src/notes/emoji-data.json", "utf8"))) add(g.group);

const out = [...keys.keys()].sort().map((k) => keys.get(k));
fs.mkdirSync(root + "/packages/i18n/keys", { recursive: true });
fs.writeFileSync(root + "/packages/i18n/keys/web.json", JSON.stringify(out, null, 1) + "\n");
console.log(out.length, "keys");
