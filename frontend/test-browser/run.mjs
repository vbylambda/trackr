// Runs equivalence.html in a real browser and fails if storage results differ.
//   node test-browser/run.mjs [--browser chromium|webkit] [--days 900] [--executable /path/to/chrome]
// Starts the Vite dev server itself.
import { createServer } from "vite";
import { chromium, webkit } from "playwright";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const which = arg("browser", "chromium");
const days = arg("days", "900");
const root = fileURLToPath(new URL("..", import.meta.url));
const server = await createServer({ root, configFile: `${root}/vite.config.ts`, server: { port: 5199, strictPort: true }, logLevel: "error" });
await server.listen();
const exe = arg("executable", process.env.CHROME_PATH);
// A persistent profile, not the default throwaway context: WebKit treats a
// throwaway context like Private Browsing, where OPFS sync access handles
// fail ("unknown transient reason"). Real home-screen Safari is persistent.
const profile = mkdtempSync(join(tmpdir(), "trackr-browser-"));
const browser = await (which === "webkit" ? webkit : chromium).launchPersistentContext(profile, exe && which === "chromium" ? { executablePath: exe } : {});
let failed = false;
try {
  const page = await browser.newPage();
  page.on("console", (m) => m.type() === "error" && console.error("[page]", m.text()));
  const wait = async () => { await page.waitForFunction(() => window.__result, null, { timeout: 15 * 60_000 }); return page.evaluate(() => window.__result); };
  await page.goto(`http://localhost:5199/test-browser/equivalence.html?days=${days}`);
  const r = await wait();
  console.log(JSON.stringify(r, null, 2));
  if (!r.ok) failed = true;
  // Reload: the OPFS database must still be there.
  await page.goto(`http://localhost:5199/test-browser/equivalence.html?phase=reopen&expectPlays=${r.playsAfterDelete}`);
  const r2 = await wait();
  console.log(JSON.stringify(r2));
  if (!r2.ok) failed = true;
} finally {
  await browser.close();
  await server.close();
  rmSync(profile, { recursive: true, force: true });
}
console.log(failed ? "FAILED" : "PASSED");
process.exit(failed ? 1 : 0);
