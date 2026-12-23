/**
 * The files an HTML preview may put in the page it shows (`fs.read` / `fs.readBase64` with `forPage`).
 *
 * The page isn't trusted and runs its own scripts, so whatever is read for it can leave the computer (inside an image's
 * address, say). It gets what a page is made of, from where its own project is: styles, scripts, pictures, fonts and
 * media in the Space's folder, or in the page's own folder when the page is outside it or the Space is the home folder
 * or wider. Never a hidden file or folder, and links are followed first: a repository can hold one to `~/.ssh`.
 */
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, relative, sep } from "node:path";
import { RpcError } from "@melon/rpc-protocol";
import { isInside } from "../platform.js";

const ASSET =
  /\.(?:css|m?js|png|jpe?g|gif|webp|bmp|ico|avif|apng|svg|woff2?|ttf|otf|mp4|m4v|webm|mov|mp3|m4a|wav|ogg)$/i;

const refused = (): RpcError =>
  new RpcError("permission_denied", "a previewed page may only use its own project's files");

/** The real path of `file` when the page `page` may use it; throws otherwise. All absolute; `root` is the Space's. */
export async function pageAsset(root: string, page: string, file: string, home: string = homedir()): Promise<string> {
  const [realRoot, realPage, realFile, realHome] = await Promise.all([root, page, file, home].map((p) => realpath(p)));
  const project = isInside(realRoot!, realPage!) && !isInside(realRoot!, realHome!) ? realRoot! : dirname(realPage!);
  const inside = relative(project, realFile!);
  if (!isInside(project, realFile!) || !ASSET.test(realFile!) || inside.split(sep).some((part) => part.startsWith(".")))
    throw refused();
  return realFile!;
}

/** The same rule for a Space reached over plain ssh: shell that sets `$f` to the real path, or fails. `q` quotes. */
export function remotePageAsset(page: string, file: string, q: (s: string) => string): string {
  if (!ASSET.test(file)) throw refused();
  return [
    `f=$(readlink -f -- ${q(file)})`,
    `p=$(readlink -f -- ${q(page)})`,
    `h=$(cd && pwd -P)`,
    `r=$(pwd -P)`,
    `d=\${p%/*}`,
    `case "$h/" in "\${r%/}/"*) ;; *) case "$p" in "$r"/*) d=$r;; esac;; esac`,
    `case "$f" in "$d"/*) ;; *) exit 3;; esac`,
    `case "\${f#"$d"}" in */.*) exit 3;; esac`,
    `case "$(printf %s "$f" | tr A-Z a-z)" in ${["css", "js", "mjs", "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "apng", "svg", "woff", "woff2", "ttf", "otf", "mp4", "m4v", "webm", "mov", "mp3", "m4a", "wav", "ogg"].map((e) => `*.${e}`).join("|")}) ;; *) exit 3;; esac`,
  ].join(" && ");
}
