import { chromium } from "playwright";
const origin = process.argv[2];
const RUNS = 3;
const LISTING = 'a[href^="/nft?type="]';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function tab(context) {
  const page = await context.newPage();
  const calls = { all: 0, eth_getLogs: 0, s429: 0 };
  page.on("request", (r) => {
    if (!r.url().includes("rpc.vinuchain.org") || r.method() !== "POST") return;
    const { method } = JSON.parse(r.postData() || "{}");
    calls.all++; calls[method] = (calls[method] ?? 0) + 1;
  });
  page.on("response", (r) => { if (r.status() === 429) calls.s429++; });
  page.on("requestfailed", (r) => { if (r.url().includes("rpc.vinuchain.org")) calls.failed = (calls.failed ?? 0) + 1; });
  return { page, calls, take() { const c = { ...calls }; for (const k in calls) calls[k] = 0; return JSON.stringify(c); } };
}
const secs = (t) => ((performance.now() - t) / 1000).toFixed(1);
const history = (page) => page.waitForFunction(() => {
  const rows = [...document.querySelectorAll(".nft-provenance dd")];
  return /^block \d+|^No mint event/.test((rows[rows.length - 1]?.textContent ?? "").trim());
}, null, { timeout: 90000 });
const PAGES = [["/marketplace/", ".marketplace-listing"], ["/address/?address=0x12bd0b15d5010de455dce7944265fe1d35a84023", ".address-profile__section .card"]];
console.log("| Page | Run | First load (s) | Reload (s) | Calls on reload |\n|---|---|---|---|---|");
for (const [path, ready] of PAGES) for (let run = 1; run <= RUNS; run++) {
  await sleep(5000);
  const browser = await chromium.launch();
  const context = await browser.newContext();
  const { page, take } = await tab(context);
  let t = performance.now();
  await page.goto(origin + path, { waitUntil: "commit" });
  await page.locator(ready).first().waitFor({ timeout: 90000 });
  const cold = secs(t); await sleep(3000); take();
  t = performance.now();
  await page.reload({ waitUntil: "commit" });
  await page.locator(ready).first().waitFor({ timeout: 90000 });
  const warm = secs(t); await sleep(3000);
  console.log(`| ${path.slice(0, 13)} | ${run} | ${cold} | ${warm} | ${take()} |`);
  if (path === "/marketplace/") {
    t = performance.now();
    await page.locator(LISTING).first().click();
    await history(page);
    console.log(`  item history, opened from that reloaded marketplace: ${secs(t)} s, ${take()}`);
  }
  await browser.close();
}
