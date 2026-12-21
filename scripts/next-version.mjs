// Works out the version of the next desktop release, for release.yml.
//
// The version in desktop/src-tauri/tauri.conf.json is the starting point:
// 3.0.0 is released as 3.0.0, and later releases become 3.0.1, 3.0.2 and so
// on by themselves. To start 3.1 or 4.0, change it there (npm run set-version).
//
// Prints GitHub Actions outputs: version, and changed (whether app code
// differs from the last release; a failed release is therefore retried).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const APP_PATHS = ["desktop", "frontend/src", "frontend/index.html", "core/src", "package-lock.json"];
const parse = (v) => v.split(".").map(Number);
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** Always newer than every released version, or installed apps would never offer it. */
export function nextVersion(base, tags) {
  if (!/^\d+\.\d+\.\d+$/.test(base)) throw new Error(`Not a version: ${base}`);
  const released = tags.map((t) => t.match(/^desktop-v(\d+\.\d+\.\d+)$/)?.[1]).filter(Boolean).map(parse).sort(compare);
  const last = released.at(-1);
  const want = parse(base);
  if (!last || compare(want, last) > 0) return { version: base, lastTag: last ? `desktop-v${last.join(".")}` : null };
  if (want[0] !== last[0] || want[1] !== last[1]) throw new Error(`tauri.conf.json says ${base}, but ${last.join(".")} is already released.`);
  return { version: `${last[0]}.${last[1]}.${last[2] + 1}`, lastTag: `desktop-v${last.join(".")}` };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
  const base = JSON.parse(readFileSync(new URL("../desktop/src-tauri/tauri.conf.json", import.meta.url), "utf8")).version;
  const { version, lastTag } = nextVersion(base, git("tag", "--list", "desktop-v*").split("\n"));
  const changed = !lastTag || git("diff", "--name-only", lastTag, "HEAD", "--", ...APP_PATHS) !== "";
  console.log(`version=${version}\nchanged=${changed}`);
}
