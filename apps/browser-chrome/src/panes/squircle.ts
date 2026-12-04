/**
 * Squircles: rounded rectangles with Apple's continuous corners (the curvature eases in, no visible joint where the
 * corner meets the side), as the app icons and the system's own cards have. Each corner is three cubic Béziers that
 * reach 1.528665 × the radius along each side; the radius is capped so neighbouring corners don't overlap.
 */

/** The largest radius continuous corners fit on a `w` × `h` box. */
export function maxSquircleRadius(w: number, h: number): number {
  return Math.min(w, h) / 2 / 1.528665;
}

type Sink = {
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  bezierCurveTo(c1x: number, c1y: number, c2x: number, c2y: number, x: number, y: number): void;
  closePath(): void;
};

/** Adds a squircle to the current path of `ctx` (a canvas context or a Path2D). */
export function squirclePath(ctx: Sink, x: number, y: number, w: number, h: number, radius: number): void {
  const r = Math.max(0, Math.min(radius, maxSquircleRadius(w, h)));
  const R = x + w;
  const B = y + h;
  const k = (n: number) => n * r;
  ctx.moveTo(x + k(1.528665), y);
  // Top edge → top-right corner.
  ctx.lineTo(R - k(1.528665), y);
  ctx.bezierCurveTo(R - k(1.088493), y, R - k(0.868407), y + k(0.025489), R - k(0.631494), y + k(0.074911));
  ctx.bezierCurveTo(R - k(0.372824), y + k(0.169056), R - k(0.169056), y + k(0.372824), R - k(0.074911), y + k(0.631494));
  ctx.bezierCurveTo(R - k(0.025489), y + k(0.868407), R, y + k(1.088493), R, y + k(1.528665));
  // Right edge → bottom-right corner.
  ctx.lineTo(R, B - k(1.528665));
  ctx.bezierCurveTo(R, B - k(1.088493), R - k(0.025489), B - k(0.868407), R - k(0.074911), B - k(0.631494));
  ctx.bezierCurveTo(R - k(0.169056), B - k(0.372824), R - k(0.372824), B - k(0.169056), R - k(0.631494), B - k(0.074911));
  ctx.bezierCurveTo(R - k(0.868407), B - k(0.025489), R - k(1.088493), B, R - k(1.528665), B);
  // Bottom edge → bottom-left corner.
  ctx.lineTo(x + k(1.528665), B);
  ctx.bezierCurveTo(x + k(1.088493), B, x + k(0.868407), B - k(0.025489), x + k(0.631494), B - k(0.074911));
  ctx.bezierCurveTo(x + k(0.372824), B - k(0.169056), x + k(0.169056), B - k(0.372824), x + k(0.074911), B - k(0.631494));
  ctx.bezierCurveTo(x + k(0.025489), B - k(0.868407), x, B - k(1.088493), x, B - k(1.528665));
  // Left edge → top-left corner.
  ctx.lineTo(x, y + k(1.528665));
  ctx.bezierCurveTo(x, y + k(1.088493), x + k(0.025489), y + k(0.868407), x + k(0.074911), y + k(0.631494));
  ctx.bezierCurveTo(x + k(0.169056), y + k(0.372824), x + k(0.372824), y + k(0.169056), x + k(0.631494), y + k(0.074911));
  ctx.bezierCurveTo(x + k(0.868407), y + k(0.025489), x + k(1.088493), y, x + k(1.528665), y);
  ctx.closePath();
}

/** The same squircle as an SVG path (`d`), for icons and CSS `clip-path: path(…)`. */
export function squircleSvg(x: number, y: number, w: number, h: number, radius: number): string {
  const parts: string[] = [];
  const f = (n: number) => +n.toFixed(3);
  squirclePath(
    {
      moveTo: (a, b) => parts.push(`M${f(a)} ${f(b)}`),
      lineTo: (a, b) => parts.push(`L${f(a)} ${f(b)}`),
      bezierCurveTo: (a, b, c, d, e, g) => parts.push(`C${f(a)} ${f(b)} ${f(c)} ${f(d)} ${f(e)} ${f(g)}`),
      closePath: () => parts.push("Z"),
    },
    x,
    y,
    w,
    h,
    radius,
  );
  return parts.join("");
}
