/** Arabic mirrors the window (docs/I18N.md): what is computed from pointer positions and offsets has to know. */
export const isRTL = (): boolean => document.documentElement.dir === "rtl";
