import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { nextVersion } from "./next-version.mjs";
import { checkManifest, checkSignature } from "./desktop-release.mjs";

test("the next version starts at the configured one, then counts up", () => {
  const old = ["desktop-v0.2.8", "desktop-v0.2.10", "other"];
  assert.deepEqual(nextVersion("3.0.0", old), { version: "3.0.0", lastTag: "desktop-v0.2.10" });
  assert.equal(nextVersion("3.0.0", [...old, "desktop-v3.0.0"]).version, "3.0.1");
  assert.equal(nextVersion("3.0.0", [...old, "desktop-v3.0.9", "desktop-v3.0.10"]).version, "3.0.11");
  assert.equal(nextVersion("3.1.0", [...old, "desktop-v3.0.10"]).version, "3.1.0");
  assert.equal(nextVersion("3.0.0", [""]).version, "3.0.0");
  // Installed apps ignore anything older than what they have.
  assert.throws(() => nextVersion("3.0.0", ["desktop-v3.1.0"]), /already released/);
});

test("latest.json must name this version and this release's file", () => {
  const url = "https://github.com/vbylambda/trackr/releases/download/desktop-v3.0.0/Trackr_3.0.0_x64-setup.exe";
  const m = (version, url, signature = "s") => ({ version, platforms: { "windows-x86_64": { url, signature } } });
  assert.equal(checkManifest(m("3.0.0", url), "3.0.0"), "Trackr_3.0.0_x64-setup.exe");
  assert.throws(() => checkManifest(m("0.2.8", url), "3.0.0"), /expected 3\.0\.0/);
  assert.throws(() => checkManifest(m("3.0.0", url.replace("desktop-v3.0.0", "untagged-1")), "3.0.0"), /points at/);
  assert.throws(() => checkManifest(m("3.0.0", url, ""), "3.0.0"), /no signed/);
});

test("a changed installer, another key or an altered comment is rejected", () => {
  const make = (id) => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
    const b64 = (b) => Buffer.from(b).toString("base64");
    const pubkey = b64(`untrusted comment: k\n${b64(Buffer.concat([Buffer.from("Ed"), id, raw]))}\n`);
    const signFile = (file, comment = "v") => {
      const s = sign(null, createHash("blake2b512").update(file).digest(), privateKey);
      const g = sign(null, Buffer.concat([s, Buffer.from(comment)]), privateKey);
      return `untrusted comment: s\n${b64(Buffer.concat([Buffer.from("ED"), id, s]))}\ntrusted comment: ${comment}\n${b64(g)}\n`;
    };
    return { pubkey, signFile, b64 };
  };
  const a = make(Buffer.alloc(8, 1));
  const file = Buffer.from("installer");
  const good = a.signFile(file);
  checkSignature(file, a.b64(good), a.pubkey);
  assert.throws(() => checkSignature(Buffer.from("tampered"), a.b64(good), a.pubkey), /doesn't match/);
  assert.throws(() => checkSignature(file, a.b64(good), make(Buffer.alloc(8, 2)).pubkey), /different key/);
  assert.throws(() => checkSignature(file, a.b64(good.replace("comment: v", "comment: w")), a.pubkey), /altered/);
});
