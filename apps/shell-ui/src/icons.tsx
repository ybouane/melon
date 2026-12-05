/**
 * The shell's glyphs, named after the SF Symbols the macOS app draws in the same places. SF Symbols may only be used on
 * Apple platforms, so these are our own drawings of the same shapes.
 */
const PATHS = {
  "chevron.left": "M10 3.5 5.5 8l4.5 4.5",
  "chevron.right": "M6 3.5 10.500 8 6 12.500",
  "arrow.clockwise": "M12.800 8a4.800 4.800 0 1 1-1.500-3.500M11.500 1.800v2.900H8.600",
  xmark: "M4 4l8 8M12 4l-8 8",
  plus: "M8 3v10M3 8h10",
  "sidebar.left": "M2 4.500a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2zM6.200 2.500v11",
  "rectangle.split.2x1": "M2 4.500a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2zM8 2.500v11",
  magnifyingglass: "M7 11.500a4.500 4.500 0 1 0 0-9 4.500 4.500 0 0 0 0 9zM10.300 10.300 13.500 13.500",
  globe:
    "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM2 8h12M8 2c1.800 1.600 2.600 3.600 2.600 6S9.800 12.400 8 14c-1.800-1.600-2.600-3.600-2.600-6S6.200 3.600 8 2z",
  "window.minimize": "M3 8h10",
  "window.maximize": "M3.500 3.500h9v9h-9z",
  "window.restore": "M3.500 5.500h7v7h-7zM5.500 5.500v-2h7v7h-2",
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      <path
        d={PATHS[name]}
        fill="none"
        stroke="currentColor"
        strokeWidth={name.startsWith("window.") ? 1 : 1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function Favicon({ src, size = 16 }: { src?: string; size?: number }) {
  return src ? (
    <img src={src} width={size} height={size} alt="" draggable={false} />
  ) : (
    <Icon name="globe" size={size} />
  );
}
