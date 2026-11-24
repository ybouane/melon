/** Where agent prose resolves relative images and file links, and how images open. */
import { createContext } from "react";

/** Where prose resolves relative images and file links: the run's Space + working directory. */
export const ProseCtx = createContext<{
  spaceId?: string;
  cwd?: string;
  readImage?: (path: string) => Promise<string | null>;
  /** An image a tool returned, stored by the Core (`AgentImage.ref`). */
  readMedia?: (ref: string) => Promise<string | null>;
  /** Open images full size, as a gallery starting at `index`. */
  showImages?: (srcs: string[], index: number) => void;
}>({});
