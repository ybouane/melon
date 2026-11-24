/** highlight.js, loaded on first use (it's large): prose and the composer's code blocks share one copy. */
type Hljs = typeof import("highlight.js").default;
let hljs: Hljs | null = null;
let hljsLoad: Promise<Hljs> | null = null;
/** The loaded highlighter, or null until `loadHljs` resolves. */
export const getHljs = (): Hljs | null => hljs;
export const loadHljs = (): Promise<Hljs> =>
  (hljsLoad ??= import("highlight.js/lib/common").then((m) => (hljs = m.default as unknown as Hljs)));
