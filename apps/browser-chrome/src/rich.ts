import { createElement, Fragment, type ReactNode } from "react";
import { tParts } from "@melon/i18n";

/** `rich("Press {key} to stop", { key: <kbd>esc</kbd> })`: one sentence to translate, with elements inside it. */
export const rich = (english: string, vars: Record<string, ReactNode>): ReactNode => createElement(Fragment, null, ...tParts(english, vars));
