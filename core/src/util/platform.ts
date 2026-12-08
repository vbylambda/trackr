/**
 * Collapses Spotify's raw platform strings into a small set of families for
 * the platform breakdown. Raw strings vary a lot across years, e.g.
 * "Windows 10 (10.0.19041; x64)", "iOS 15.1 (iPhone12,1)",
 * "Android OS 11 API 30 (samsung, SM-G991B)", "web_player windows 10;chrome 96",
 * "Partner sonos_<model>", "windows", "ios", "android".
 * The raw string is kept in plays.platform, so this can be refined later and
 * re-applied with a single UPDATE.
 */
export type PlatformFamily =
  | "windows" | "mac" | "linux" | "ios" | "android" | "web"
  | "speaker" | "tv" | "console" | "car" | "watch" | "other";

export function platformFamily(raw: string | null | undefined): PlatformFamily {
  if (!raw) return "other";
  const s = raw.toLowerCase();
  if (s.includes("web_player") || s.startsWith("web ") || s === "web") return "web";
  if (s.includes("watch")) return "watch";
  if (s.startsWith("ios") || s.includes("iphone") || s.includes("ipad")) return "ios";
  if (s.startsWith("android") || s.includes("android")) {
    if (s.includes("tv")) return "tv";
    if (s.includes("auto")) return "car";
    return "android";
  }
  if (s.startsWith("windows") || s.includes("windows")) return "windows";
  if (s.startsWith("os x") || s.includes("macos") || s.includes("os x") || s.startsWith("mac")) return "mac";
  if (s.includes("linux")) return "linux";
  if (s.includes("playstation") || s.includes("xbox") || s.includes("ps4") || s.includes("ps5")) return "console";
  if (s.includes("tv") || s.includes("tizen") || s.includes("webos") || s.includes("roku") || s.includes("fire")) return "tv";
  if (s.includes("sonos") || s.includes("speaker") || s.includes("cast") || s.includes("echo") || s.includes("alexa") || s.includes("bose")) return "speaker";
  if (s.includes("car") || s.includes("tesla")) return "car";
  return "other";
}
