// Sets the version everywhere it is written down: npm run set-version 3.1.0
import { readFileSync, writeFileSync } from "node:fs";

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) {
  console.error("Usage: npm run set-version <major.minor.patch>");
  process.exit(1);
}
const edit = (file, pattern) => {
  const url = new URL(`../${file}`, import.meta.url);
  const text = readFileSync(url, "utf8");
  if (!pattern.test(text)) throw new Error(`No version found in ${file}`);
  writeFileSync(url, text.replace(pattern, (_, before, after) => `${before}${version}${after}`));
};
for (const f of ["desktop/src-tauri/tauri.conf.json", "desktop/package.json", "frontend/package.json", "core/package.json", "cloud/package.json"]) {
  edit(f, /("version": ")[^"]+(")/);
}
edit("desktop/src-tauri/Cargo.toml", /(^version = ")[^"]+(")/m);
edit("desktop/src-tauri/Cargo.lock", /(name = "trackr"\r?\nversion = ")[^"]+(")/);
// Lock files record each workspace package's version too.
for (const [f, keys] of [["package-lock.json", ["core", "desktop", "frontend"]], ["cloud/package-lock.json", [""]], ["frontend/package-lock.json", [""]]]) {
  const url = new URL(`../${f}`, import.meta.url);
  const lock = JSON.parse(readFileSync(url, "utf8"));
  for (const k of keys) if (lock.packages[k]?.version) lock.packages[k].version = version;
  if (keys.includes("") && lock.version) lock.version = version;
  writeFileSync(url, `${JSON.stringify(lock, null, 2)}\n`);
}
console.log(`Version is now ${version}`);
