// Steps of the desktop release job (release.yml), around tauri-action:
//   clear-draft  removes an unpublished draft of this version from a failed run
//   verify       downloads the draft and checks what an installed app checks
//   publish      makes it public, then reads it back as an installed app would
import { createHash, createPublicKey, verify as edVerify } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";

const REPO = process.env.GITHUB_REPOSITORY ?? "vbylambda/trackr";
const API = `${process.env.GITHUB_API_URL ?? "https://api.github.com"}/repos/${REPO}`;
const LATEST = `https://github.com/${REPO}/releases/latest/download/latest.json`;

async function gh(path, init = {}) {
  const { headers, ...rest } = init;
  const res = await fetch(`${API}${path}`, { ...rest, headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, ...headers } });
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res;
}

/**
 * Checks a Tauri update signature (minisign format) against the public key
 * that installed apps have built in. Throws if they would reject the file.
 */
export function checkSignature(file, signature, pubkey) {
  const lines = (b64) => Buffer.from(b64, "base64").toString("utf8").split(/\r?\n/);
  const key = Buffer.from(lines(pubkey)[1], "base64"); // "Ed", 8-byte key id, 32-byte key
  const [, sigLine, comment, globalLine] = lines(signature);
  const sig = Buffer.from(sigLine, "base64"); // "ED" (hashed) or "Ed", key id, 64-byte signature
  if (!key.subarray(2, 10).equals(sig.subarray(2, 10))) throw new Error("Signed with a different key from the one installed apps trust.");
  const ed = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), key.subarray(10)]), format: "der", type: "spki" });
  const hashed = sig.subarray(0, 2).toString() === "ED";
  const body = hashed ? createHash("blake2b512").update(file).digest() : file;
  if (!edVerify(null, body, ed, sig.subarray(10))) throw new Error("The signature doesn't match the installer.");
  const trusted = Buffer.concat([sig.subarray(10), Buffer.from(comment.replace(/^trusted comment: /, ""))]);
  if (!edVerify(null, trusted, ed, Buffer.from(globalLine, "base64"))) throw new Error("The signature's comment was altered.");
}

/** Checks latest.json, and returns the installer's file name. */
export function checkManifest(manifest, version) {
  if (manifest.version !== version) throw new Error(`latest.json says ${manifest.version}, expected ${version}.`);
  const win = manifest.platforms?.["windows-x86_64"];
  if (!win?.signature || !win.url) throw new Error("latest.json has no signed Windows download.");
  const prefix = `https://github.com/${REPO}/releases/download/desktop-v${version}/`;
  if (!win.url.startsWith(prefix)) throw new Error(`latest.json points at ${win.url}, expected ${prefix}...`);
  return basename(win.url);
}

const commands = {
  async "clear-draft"(version) {
    const all = await (await gh("/releases?per_page=100")).json();
    for (const r of all.filter((r) => r.draft && r.tag_name === `desktop-v${version}`)) {
      await gh(`/releases/${r.id}`, { method: "DELETE" });
      console.log(`Removed the unfinished draft of ${version}`);
    }
  },
  async verify(version) {
    const assets = await (await gh(`/releases/${process.env.RELEASE_ID}/assets?per_page=100`)).json();
    const download = async (name) => {
      const a = assets.find((x) => x.name === name);
      if (!a) throw new Error(`${name} wasn't uploaded (found: ${assets.map((x) => x.name).join(", ") || "nothing"}).`);
      return Buffer.from(await (await gh(`/releases/assets/${a.id}`, { headers: { Accept: "application/octet-stream" } })).arrayBuffer());
    };
    const manifest = JSON.parse((await download("latest.json")).toString("utf8"));
    const name = checkManifest(manifest, version);
    const setup = await download(name);
    const { pubkey } = JSON.parse(readFileSync(new URL("../desktop/src-tauri/tauri.conf.json", import.meta.url), "utf8")).plugins.updater;
    checkSignature(setup, manifest.platforms["windows-x86_64"].signature, pubkey);
    mkdirSync("release-check", { recursive: true });
    writeFileSync(`release-check/${name}`, setup);
    console.log(`${name}: ${setup.length} bytes, signature and version correct`);
  },
  async publish(version) {
    await gh(`/releases/${process.env.RELEASE_ID}`, { method: "PATCH", body: JSON.stringify({ draft: false, make_latest: "true" }) });
    for (let i = 0; i < 12; i++) {
      const m = await fetch(LATEST, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (m?.version === version) return console.log(`Published. Installed apps now see ${version}`);
      await new Promise((r) => setTimeout(r, 5000));
    }
    throw new Error(`Published, but ${LATEST} doesn't show ${version} yet. Check the Releases page.`);
  },
};

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await commands[process.argv[2]](process.env.VERSION);
}
