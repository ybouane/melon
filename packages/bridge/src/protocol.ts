/**
 * What the shell UI (a trusted internal page) and the native shell say to each other. The native side only owns
 * pages and where they are on screen; tabs, Spaces and splits are the UI's. Only the shell's own origin gets this
 * channel: web pages and web tools never do.
 */
export type PageId = string;

/** In window DIPs. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type Material = "none" | "mica" | "mica-alt" | "acrylic" | "vibrancy" | "blur";

export type Command =
  | { type: "page.create"; page: PageId; profile: string; url: string }
  | { type: "page.close"; page: PageId }
  | { type: "page.navigate"; page: PageId; url: string }
  | { type: "page.back" | "page.forward" | "page.reload" | "page.stop" | "page.focus"; page: PageId }
  /** The pages on screen, all of them: a page not listed is hidden. */
  | { type: "layout.set"; frames: (Rect & { page: PageId; radius: number })[] }
  /** The UI draws above the pages inside `rect`, with the pages blurred behind it; null takes it down. */
  | { type: "overlay.set"; rect: (Rect & { radius: number }) | null }
  | { type: "window.minimize" | "window.toggleMaximize" | "window.close" }
  | { type: "window.material"; material: Material };

export interface PageState {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** A data: URL, fetched by the native side so the shell UI never loads anything from the web itself. */
  favicon?: string;
}

export type Event =
  | { type: "ready"; materials: Material[] }
  | ({ type: "page.state"; page: PageId } & Partial<PageState>)
  /** A page asked for another (a link opening a tab, window.open). */
  | { type: "page.open"; opener: PageId; url: string; background: boolean }
  /** The browser opened a page by itself (a popup or a link, keeping its opener): the UI gives it a tab, and does not
   * create it. `opener` is empty when none is known. */
  | { type: "page.adopted"; page: PageId; opener: string; url: string; background: boolean }
  /** The page closed itself or its process is gone for good. */
  | { type: "page.closed"; page: PageId }
  | { type: "page.focused"; page: PageId }
  | { type: "shortcut"; name: string }
  | { type: "window.state"; width: number; height: number; maximized: boolean; active: boolean };

export interface Host {
  send(command: Command): void;
  /** Returns the function that stops listening. */
  listen(listener: (event: Event) => void): () => void;
}
