/**
 * "Stacked alpha" video: how the native recorder ships a see-through (glass) window recording in plain H.264.
 * Each frame is W × 2H: the TOP H rows are the colour PREMULTIPLIED by alpha, the BOTTOM H rows are that alpha as
 * grey. The clip displays at W × H. H.264 is video range, so the decoded grey is mapped to alpha with clamping (and
 * a hair of snapping at both ends, so compression noise can't leave a faint veil in the clear corners or a speck of
 * see-through in opaque parts).
 *
 * The maths lives here as plain functions (unit-tested) and as the identical GLSL used per frame by
 * `StackedAlphaUnpacker` (WebGL; a CPU path is the fallback when WebGL is unavailable).
 */

/** Decoded grey at or below LO is fully clear, at or above HI fully opaque; linear in between. */
export const ALPHA_LO = 3 / 255;
export const ALPHA_HI = 252 / 255;

/** Alpha (0…1) from the decoded grey of the bottom half (0…1, already expanded from video range by the decoder). */
export function alphaFromGrey(grey: number): number {
  const a = (grey - ALPHA_LO) / (ALPHA_HI - ALPHA_LO);
  return a <= 0 ? 0 : a >= 1 ? 1 : a;
}

/** One pixel → premultiplied RGBA (0…1). Colour can't exceed its alpha (a premultiplied invariant compression can
 *  break), so it's clamped to it — no glow at soft edges, nothing at all where alpha is 0. */
export function unstackPremultiplied(r: number, g: number, b: number, grey: number): [number, number, number, number] {
  const a = alphaFromGrey(grey);
  const c = (v: number) => Math.max(0, Math.min(v, a));
  return [c(r), c(g), c(b), a];
}

/** One 8-bit pixel → STRAIGHT (non-premultiplied) 8-bit RGBA, as ImageData wants. */
export function unstackStraight8(r: number, g: number, b: number, grey: number): [number, number, number, number] {
  const [pr, pg, pb, a] = unstackPremultiplied(r / 255, g / 255, b / 255, grey / 255);
  if (a <= 0) return [0, 0, 0, 0];
  const s = (v: number) => Math.round(Math.min(1, v / a) * 255);
  return [s(pr), s(pg), s(pb), Math.round(a * 255)];
}

/** A whole stacked RGBA frame (`w` × 2`h`) → a straight-alpha `w` × `h` RGBA buffer (the CPU path). */
export function unstackImageData(src: Uint8ClampedArray, w: number, h: number, out: Uint8ClampedArray): void {
  const half = w * h * 4;
  for (let i = 0; i < half; i += 4) {
    // Grey: the green channel (luma-heaviest, and R = G = B for a grey anyway).
    const p = unstackStraight8(src[i]!, src[i + 1]!, src[i + 2]!, src[half + i + 1]!);
    out[i] = p[0];
    out[i + 1] = p[1];
    out[i + 2] = p[2];
    out[i + 3] = p[3];
  }
}

const VERT = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  // Top of the canvas = top of the frame (row 0 of the uploaded texture).
  v_uv = vec2(a_pos.x * 0.5 + 0.5, 0.5 - a_pos.y * 0.5);
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

// Same maths as unstackPremultiplied. The canvas is exactly W × H, so every fragment samples a texel centre of the
// top half (colour) and the matching texel of the bottom half (alpha): no bleed across the seam.
const FRAG = `
precision mediump float;
uniform sampler2D u_tex;
varying vec2 v_uv;
void main() {
  vec3 c = texture2D(u_tex, vec2(v_uv.x, v_uv.y * 0.5)).rgb;
  float grey = texture2D(u_tex, vec2(v_uv.x, 0.5 + v_uv.y * 0.5)).g;
  float a = clamp((grey - ${ALPHA_LO.toFixed(6)}) / ${(ALPHA_HI - ALPHA_LO).toFixed(6)}, 0.0, 1.0);
  gl_FragColor = vec4(min(c, vec3(a)), a);
}`;

type AnyCanvas = OffscreenCanvas | HTMLCanvasElement;

function makeCanvas(w: number, h: number): AnyCanvas {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

/** Turns stacked frames into a W × H canvas with real (premultiplied) alpha, ready for `drawImage`. */
export class StackedAlphaUnpacker {
  readonly canvas: AnyCanvas;
  private gl: WebGLRenderingContext | null = null;
  private tex: WebGLTexture | null = null;
  // CPU fallback state.
  private cpuSrc: AnyCanvas | null = null;

  constructor(
    readonly w: number,
    readonly h: number,
  ) {
    this.canvas = makeCanvas(w, h);
    const gl = this.canvas.getContext("webgl", {
      premultipliedAlpha: true,
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: true,
    }) as WebGLRenderingContext | null;
    if (gl && this.setup(gl)) this.gl = gl;
  }

  get usesGpu(): boolean {
    return this.gl != null;
  }

  private setup(gl: WebGLRenderingContext): boolean {
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      return gl.getShaderParameter(s, gl.COMPILE_STATUS) ? s : null;
    };
    const vs = sh(gl.VERTEX_SHADER, VERT);
    const fs = sh(gl.FRAGMENT_SHADER, FRAG);
    if (!vs || !fs) return false;
    const prog = gl.createProgram()!;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return false;
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, "a_pos");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.uniform1i(gl.getUniformLocation(prog, "u_tex"), 0);
    gl.viewport(0, 0, this.w, this.h);
    return true;
  }

  /** Unpack one stacked frame (`source` is W × 2H). Returns the canvas holding the W × H result. */
  draw(source: CanvasImageSource & TexImageSource): AnyCanvas {
    const gl = this.gl;
    if (gl) {
      gl.bindTexture(gl.TEXTURE_2D, this.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      return this.canvas;
    }
    // CPU: read the stacked frame back and combine the halves (slow, but correct).
    const src = (this.cpuSrc ??= makeCanvas(this.w, this.h * 2));
    const sc = src.getContext("2d", { willReadFrequently: true }) as CanvasRenderingContext2D | null;
    const dc = this.canvas.getContext("2d") as CanvasRenderingContext2D | null;
    if (!sc || !dc) return this.canvas;
    sc.clearRect(0, 0, this.w, this.h * 2);
    sc.drawImage(source, 0, 0, this.w, this.h * 2);
    const px = sc.getImageData(0, 0, this.w, this.h * 2).data;
    const out = dc.createImageData(this.w, this.h);
    unstackImageData(px, this.w, this.h, out.data);
    dc.putImageData(out, 0, 0);
    return this.canvas;
  }

  dispose(): void {
    const gl = this.gl;
    if (gl) {
      gl.deleteTexture(this.tex);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
    this.gl = null;
    this.cpuSrc = null;
  }
}
