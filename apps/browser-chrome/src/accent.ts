/** The Space accent as tools wear it (SinglePane for tool tabs, the mobile notes editor). */

/** A tool wears its Space's color. Pale or very dark accents are pulled into a range text and buttons can sit on. */
export function toolAccent(hex: string | undefined): string | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex ?? "");
  if (!m) return null;
  const n = parseInt(m[1]!, 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => v / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const h = d === 0 ? 215 : 60 * (max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4);
  const light = (max + min) / 2;
  const sat = d === 0 ? 0 : d / (1 - Math.abs(2 * light - 1));
  return `hsl(${h.toFixed(0)} ${Math.max(sat * 100, d === 0 ? 0 : 45).toFixed(0)}% ${Math.min(Math.max(light * 100, 44), 54).toFixed(0)}%)`;
}
