/**
 * Accent colour maths. Everything is derived from one hex: tints, a
 * text-on-accent colour that passes WCAG AA, an OKLCH lightness ramp for
 * heatmaps, and a contrast guard against the card background.
 */
type RGB = [number, number, number];

export function parseHex(hex: string): RGB | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

export function toHex([r, g, b]: RGB): string {
  return "#" + [r, g, b].map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0")).join("");
}

const lin = (c: number) => {
  c /= 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
};
const unlin = (c: number) => 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);

export function luminance(rgb: RGB): number {
  const [r, g, b] = rgb.map(lin);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: RGB, b: RGB): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export function rgbToOklch([r8, g8, b8]: RGB): [number, number, number] {
  const r = lin(r8), g = lin(g8), b = lin(b8);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const C = Math.sqrt(A * A + B * B);
  const H = ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360;
  return [L, C, H];
}

export function oklchToRgb(L: number, C: number, H: number): RGB {
  // Reduce chroma until the colour fits in sRGB.
  for (let c = C; c >= 0; c -= 0.005) {
    const a = c * Math.cos((H * Math.PI) / 180);
    const b = c * Math.sin((H * Math.PI) / 180);
    const l = Math.pow(L + 0.3963377774 * a + 0.2158037573 * b, 3);
    const m = Math.pow(L - 0.1055613458 * a - 0.0638541728 * b, 3);
    const s = Math.pow(L - 0.0894841775 * a - 1.291485548 * b, 3);
    const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
    const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
    const bb = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
    if (r >= -0.001 && r <= 1.001 && g >= -0.001 && g <= 1.001 && bb >= -0.001 && bb <= 1.001) {
      return [unlin(Math.max(0, r)), unlin(Math.max(0, g)), unlin(Math.max(0, bb))];
    }
  }
  return [unlin(L ** 3), unlin(L ** 3), unlin(L ** 3)];
}

const CARD: RGB = [0x14, 0x14, 0x17];
const BLACK: RGB = [0, 0, 0];
const WHITE: RGB = [255, 255, 255];

export interface AccentTokens {
  accent: string;
  /** Accent adjusted to ≥ 3:1 on cards, used for text and thin lines. */
  accentText: string;
  hover: string;
  pressed: string;
  onAccent: string;
  rgb: string;
  ramp: string[];
  adjusted: boolean;
  contrastOnCard: number;
}

export function deriveAccent(hex: string): AccentTokens {
  const rgb = parseHex(hex) ?? [0x1e, 0xd7, 0x60];
  const [L, C, H] = rgbToOklch(rgb);
  const c = contrast(rgb, CARD);
  let text = rgb;
  let adjusted = false;
  if (c < 3) {
    adjusted = true;
    for (let l = L; l <= 1; l += 0.01) {
      text = oklchToRgb(l, C, H);
      if (contrast(text, CARD) >= 3.2) break;
    }
  }
  const onAccent = contrast(rgb, BLACK) >= contrast(rgb, WHITE) ? "#000000" : "#ffffff";
  const ramp: string[] = [];
  const steps = 7;
  for (let i = 0; i < steps; i++) {
    const t = i / (steps - 1);
    // From a dim, low-chroma version of the hue up to a bright accent.
    const e = Math.pow(t, 1.25);
    const l = 0.22 + e * (Math.max(L, 0.74) - 0.22 + 0.04);
    const ch = 0.015 + e * Math.max(C, 0.06);
    ramp.push(toHex(oklchToRgb(Math.min(l, 0.95), ch, H)));
  }
  return {
    accent: toHex(rgb),
    accentText: toHex(text),
    hover: toHex(oklchToRgb(Math.min(1, L + 0.06), C, H)),
    pressed: toHex(oklchToRgb(Math.max(0, L - 0.06), C, H)),
    onAccent,
    rgb: rgb.map(Math.round).join(" "),
    ramp,
    adjusted,
    contrastOnCard: c,
  };
}

/** Picks a ramp colour for value v in [0, 1]; 0 gets the empty-cell colour. */
export function rampColor(ramp: string[], v: number, empty = "rgba(255,255,255,0.04)"): string {
  if (!(v > 0)) return empty;
  const i = Math.min(ramp.length - 1, Math.max(1, Math.round(v * (ramp.length - 1))));
  return ramp[i];
}

/** Dominant-ish colour from an image URL (for the optional album-art accent). */
export async function colourFromImage(url: string): Promise<string | null> {
  try {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.src = url;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = c.height = 24;
    const ctx = c.getContext("2d")!;
    ctx.drawImage(img, 0, 0, 24, 24);
    const d = ctx.getImageData(0, 0, 24, 24).data;
    let best: RGB | null = null;
    let bestScore = -1;
    for (let i = 0; i < d.length; i += 4) {
      const px: RGB = [d[i], d[i + 1], d[i + 2]];
      const [l, ch] = rgbToOklch(px);
      const score = ch * (l > 0.35 && l < 0.9 ? 1 : 0.2);
      if (score > bestScore) {
        bestScore = score;
        best = px;
      }
    }
    return best ? toHex(best) : null;
  } catch {
    return null;
  }
}
