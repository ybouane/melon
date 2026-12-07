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
  terminal: "M2 3.500h12v9H2zM4.500 6.500 6.500 8l-2 1.500M8 10h3",
  sparkles: "M6.500 3 7.700 6.800 11.500 8 7.700 9.200 6.500 13 5.300 9.200 1.500 8 5.300 6.800zM12 2v4M10 4h4",
  "chevron.code": "M5.500 4.500 2 8l3.500 3.500M10.500 4.500 14 8l-3.500 3.500",
  folder: "M2 4.500a1 1 0 0 1 1-1h3.200L8 5h5a1 1 0 0 1 1 1v5.500a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z",
  branch: "M5 5.500v5M5 5.500a1.500 1.500 0 1 0 0-3 1.500 1.500 0 0 0 0 3zM5 13.500a1.500 1.500 0 1 0 0-3 1.500 1.500 0 0 0 0 3zM11 6.500a1.500 1.500 0 1 0 0-3 1.500 1.500 0 0 0 0 3zM11 6.500c0 2.500-3 2.500-6 4",
  note: "M3.500 2.500h9v11h-9zM6 6h4M6 8.500h4M6 11h2",
  checklist: "M2.500 4.500 3.700 5.700 6 3.200M2.500 11 3.700 12.200 6 9.700M8.500 4.500h5M8.500 11h5",
  pin: "M8 14s4.500-4 4.500-7.500a4.500 4.500 0 0 0-9 0C3.500 10 8 14 8 14zM8 8.500a2 2 0 1 0 0-4 2 2 0 0 0 0 4z",
  bell: "M4 11V7a4 4 0 0 1 8 0v4l1 1.500H3zM6.500 14h3",
  camera: "M2 5.500h2.500L5.500 4h5l1 1.500H14v7H2zM8 11.500a2.500 2.500 0 1 0 0-5 2.500 2.500 0 0 0 0 5z",
  "speaker.wave": "M2.500 6v4h2.500L8.500 13V3L5 6zM11 5.500a3.500 3.500 0 0 1 0 5M12.800 3.800a6 6 0 0 1 0 8.400",
  "speaker.slash": "M2.500 6v4h2.500L8.500 13V3L5 6zM11 6l3 4M14 6l-3 4",
  mic: "M8 10.500a2.500 2.500 0 0 0 2.500-2.500V4a2.500 2.500 0 0 0-5 0v4A2.500 2.500 0 0 0 8 10.500zM3.500 8a4.500 4.500 0 0 0 9 0M8 12.500V14.500",
  clipboard: "M5 3.500h6v2H5zM4 4.500h-.5v9h9v-9H12",
  lock: "M4 7.500h8v6H4zM5.500 7.500V5.500a2.500 2.500 0 0 1 5 0v2",
  "arrow.down": "M8 2.500v8.500M4.500 7.500 8 11l3.500-3.500M3 13.500h10",
  "chevron.up": "M3.500 10 8 5.500l4.500 4.500",
  "chevron.down": "M3.500 6 8 10.500 12.500 6",
  clock: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 4.500V8l2.500 1.500",
  bookmark: "M4.500 2.500h7v11L8 10.500l-3.500 3z",
  minus: "M3 8h10",
  "square.grid.2x2": "M2.500 2.500h4.500v4.500H2.500zM9 2.500h4.500v4.500H9zM2.500 9h4.500v4.500H2.500zM9 9h4.500v4.500H9z",
  "record.circle": "M8 14.500A6.500 6.500 0 1 0 8 1.500a6.500 6.500 0 0 0 0 13zM8 10.300a2.300 2.300 0 1 0 0-4.600 2.300 2.300 0 0 0 0 4.600z",
  "hand.raised": "M5.500 8.500V3.800a1 1 0 0 1 2 0V8M7.500 7.500V2.800a1 1 0 0 1 2 0V8M9.500 7.800V3.800a1 1 0 0 1 2 0v5.700c0 2.700-1.800 4.500-4.300 4.500-1.700 0-2.700-.8-3.600-2.100L2.100 9.300a1 1 0 0 1 1.600-1.100l1.800 2.100",
  shield: "M8 1.800 13 3.700v4c0 3.200-2.200 5.500-5 6.500-2.800-1-5-3.300-5-6.500v-4zM8 1.800v12.400",
  "ellipsis.circle": "M8 14.500A6.500 6.500 0 1 0 8 1.500a6.500 6.500 0 0 0 0 13zM5 8h.1M8 8h.1M11 8h.1",
  "info.circle": "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 7.200v4M8 5h.1",
  textformat: "M1.500 12.500 4 5.500l2.500 7M2.300 10.300h3.400M7.500 12.500 10.800 3.500l3.300 9M8.700 9.500h4.200",
  sliders: "M2 5h5.500M10.500 5H14M9 3.200v3.600M2 11h2.500M8 11h6M6 9.200v3.600",
  share: "M8 2.500v7.500M5 5 8 2l3 3M4 8v5.500h8V8",
  printer: "M4.500 5.500v-3h7v3M4.500 11.500h-2v-6h11v6h-2M4.500 9.500h7v4h-7z",
  location: "M14 2 2 7l5 2 2 5z",
  warning: "M8 2.500 14.500 13.500h-13zM8 6.500v3.500M8 11.800v.1",
  puzzle: "M3 6h2.500a1.500 1.500 0 1 1 3 0H11v2.500a1.500 1.500 0 1 1 0 3V13H3z",
  gear: "M8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM8 2v1.500M8 12.500V14M2 8h1.500M12.500 8H14M3.800 3.800l1 1M11.200 11.200l1 1M12.200 3.800l-1 1M4.800 11.200l-1 1",
  archivebox: "M2.500 3.500h11v3h-11zM3.500 6.500v6h9v-6M6.500 9h3",
  play: "M5 3.500v9l7.500-4.500z",
  pause: "M5.500 3.500v9M10.500 3.500v9",
  "backward.end": "M4 3.500v9M12 3.500 6 8l6 4.500z",
  "forward.end": "M12 3.500v9M4 3.500 10 8l-6 4.500z",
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
