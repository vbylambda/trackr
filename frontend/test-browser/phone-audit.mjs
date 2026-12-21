// Phone layout audit: opens every screen of the demo build at phone sizes,
// reports horizontal overflow and small tap targets, and saves screenshots.
// Usage: node test-browser/phone-audit.mjs [--executable chrome] [--out dir]
import { createServer } from "vite";
import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import { mkdirSync } from "node:fs";
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const out = arg("out", "/tmp/audit");
mkdirSync(out, { recursive: true });
const root = fileURLToPath(new URL("..", import.meta.url));
const server = await createServer({ root, configFile: `${root}/vite.config.ts`, server: { port: 5198, strictPort: true }, logLevel: "error" });
await server.listen();
const exe = arg("executable", process.env.CHROME_PATH);
const browser = await chromium.launch(exe ? { executablePath: exe } : {});
const ROUTES = ["home", "top/artists", "top/tracks", "top/albums", "top/playlists", "stats", "insights/records", "insights/habits", "insights/months", "insights/milestones", "insights/charts", "compare/artists", "compare/tracks", "compare/albums", "compare/periods", "streams", "settings", ...["appearance", "pages", "counting", "insights", "library", "sync", "app"].map((s) => `settings/${s}`), "DETAIL:artist", "DETAIL:track", "DETAIL:album", "DETAIL:playlist"];
const sizes = (arg("sizes", "375x667,390x844")).split(",").map((s) => s.split("x").map(Number));
let problems = 0;
for (const [w, h] of sizes) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  await page.goto("http://localhost:5198/demo.html#/home");
  await page.waitForSelector(".app", { timeout: 120_000 });
  await page.waitForTimeout(1500);
  for (let r of ROUTES) {
    if (r.startsWith("DETAIL:")) {
      const kind = r.slice(7);
      await page.goto(`http://localhost:5198/demo.html#/top/${kind}s`);
      await page.waitForTimeout(1200);
      const link = await page.$(`a[href*="#/${kind}/"]`);
      if (!link) { console.log(`${w}x${h} ${r}: no link found`); continue; }
      r = (await link.getAttribute("href")).replace(/^.*#\//, "");
    }
    await page.goto(`http://localhost:5198/demo.html#/${r}`);
    await page.waitForTimeout(1800);
    const rep = await page.evaluate((vw) => {
      const doc = document.documentElement;
      const over = [];
      const small = [];
      const inScroller = (el) => { for (let p = el.parentElement; p; p = p.parentElement) { const cs = getComputedStyle(p); if (/(auto|scroll|hidden)/.test(cs.overflowX) && p.scrollWidth > p.clientWidth + 1) return true; } return false; };
      for (const el of document.querySelectorAll("body *")) {
        const b = el.getBoundingClientRect();
        if (!b.width || !b.height) continue;
        const cs = getComputedStyle(el);
        if (cs.visibility === "hidden" || cs.display === "none" || cs.position === "fixed") continue;
        if ((b.right > vw + 1 || b.left < -1) && !inScroller(el)) over.push(`${el.tagName.toLowerCase()}.${[...el.classList].join(".")} [${Math.round(b.left)}..${Math.round(b.right)}]`);
        if (el.matches("button, a, input, select, [role=tab], [role=button]") && (b.height < 30 || b.width < 30) && !el.closest(".rank-row, .list-row") && b.top < innerHeight * 3) small.push(`${el.tagName.toLowerCase()}.${[...el.classList].join(".")} "${(el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 20)}" ${Math.round(b.width)}x${Math.round(b.height)}`);
      }
      return { docOverflow: doc.scrollWidth - doc.clientWidth, over: [...new Set(over)].slice(0, 12), small: [...new Set(small)].slice(0, 15) };
    }, w);
    const name = `${w}-${r.replace(/[^\w]+/g, "_").slice(0, 40)}`;
    await page.screenshot({ path: `${out}/${name}.png`, fullPage: true });
    const bad = rep.docOverflow > 0 || rep.over.length;
    if (bad) problems++;
    console.log(`${w}x${h} #/${r}: overflow ${rep.docOverflow}px${rep.over.length ? "\n   outside: " + rep.over.join("\n            ") : ""}${rep.small.length ? "\n   small taps: " + rep.small.join(" | ") : ""}`);
  }
  if (errs.length) { console.log("page errors:", errs); problems++; }
  await ctx.close();
}
await browser.close();
await server.close();
console.log(problems ? `${problems} screens with problems` : "No overflow found");
