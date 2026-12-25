import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
    hasBuild,
    useBrowser,
    browser,
    origin,
    routeOffline,
    chainAnswers,
    answerCall,
    nftPageAnswers,
    BLOCK,
    TEST_ACCOUNT,
    installMockWallet,
    connectWallet,
    waitForTextMatch,
    waitUntil,
    signUpload,
    response,
} from "./helpers/browserHarness.mjs";

// Performance budgets. Two rules decide what is asserted and what is only
// printed: gate counted work (bytes on disk, RPC round trips), never wall
// clock, which measures the runner; and set every ceiling from a measurement
// recorded here, never from a number someone remembers.

const PUBLIC_DIR = "public";
const STATS = join(PUBLIC_DIR, "webpack.stats.json");

// Gatsby's chunk groups are the browser-observed load set: app (the scripts in
// index.html) plus the route's own group, which carries the async chunks
// webpack fetches immediately. Reading index.html's <script> tags instead
// misses most of the bytes, including the two largest shared chunks (web3modal,
// and the one holding parse5 and joi).
const ROUTE_CHUNK = {
    "/": "component---src-pages-index-js",
    "/marketplace/": "component---src-pages-marketplace-js",
    "/activity/": "component---src-pages-activity-js",
    "/address/": "component---src-pages-address-js",
    "/media/": "component---src-pages-media-js",
    "/vault/": "component---src-pages-vault-js",
    "/nft/": "component---src-pages-nft-index-js",
    "/mint/": "component---src-pages-mint-js",
    "/bridge/": "component---src-pages-bridge-js",
};

// Measured 2026-12-25: 565,450 gzip on "/", peaking at 624,248 gzip on /nft/
// (11 files, 1,803,105 raw). The ceiling is that peak plus ~7%: enough headroom
// for ordinary churn, tight enough that one more top-level dependency of any
// size trips it. It is a regression budget, NOT a statement that ~565 KB of
// gzipped JS before a single interaction is good. It is not. The causes, from
// the build's source maps (raw bytes):
//   - the Markdown stack: @uiw/react-md-editor and refractor put ~280 KB of
//     gzip on every route until they moved behind the dynamic import in
//     src/pages/mint.js. What is left is the sanitizer's own remark, rehype and
//     parse5 (parse5 alone is 187 KB);
//   - web3modal 1.9 (427 KB), which bundles its own copy of React 16;
//   - ethers 5 (~285 KB with bn.js and its hash libraries), imported across src/;
//   - joi (150 KB), through src/common/schemas.js.
const GZIP_BUDGET = 670_000;

function weighRoute(path) {
    const stats = JSON.parse(readFileSync(STATS, "utf8"));
    const js = (group) => {
        const found = stats.namedChunkGroups[group];
        assert.ok(found, `webpack.stats.json has no chunk group '${group}'`);
        return found.assets.map((a) => a.name).filter((n) => n.endsWith(".js"));
    };
    const files = [...new Set([...js("app"), ...js(ROUTE_CHUNK[path])])];
    let raw = 0;
    let gzip = 0;
    for (const f of files) {
        const onDisk = join(PUBLIC_DIR, f);
        // Fail rather than skip: a stats entry with no file means a stale or
        // half-written build, and silently weighing fewer files is exactly the
        // vacuous pass this budget exists to prevent.
        assert.ok(existsSync(onDisk), `${f} is named in webpack.stats.json but missing from public/`);
        const bytes = readFileSync(onDisk);
        raw += bytes.length;
        // Gzip on disk, not stats.size: the wire cost is what users pay.
        gzip += gzipSync(bytes, { level: 9 }).length;
    }
    return { files, raw, gzip };
}

for (const path of Object.keys(ROUTE_CHUNK)) {
    test(`bundle: ${path} initial JS stays within budget`, { skip: !hasBuild }, () => {
        const { files, raw, gzip } = weighRoute(path);
        console.log(
            `bundle ${path}: ${files.length} JS files, ${raw} raw, ${gzip} gzip (budget ${GZIP_BUDGET})`
        );
        assert.ok(
            gzip <= GZIP_BUDGET,
            `${path} ships ${gzip} bytes of gzipped JS before any interaction, budget ${GZIP_BUDGET}`
        );
    });
}

// --- request counts ---------------------------------------------------------

useBrowser();

// The budget proves the editor is off first load; this proves it still arrives.
// A failed load falls back to a plain textarea, so without this an editor
// upgrade or CSP change that breaks the chunk would leave every check green.
test("/mint/ fetches the Markdown editor only when Markdown is chosen", { skip: !hasBuild }, async () => {
    const context = await browser.newContext();
    try {
        const page = await context.newPage();
        await routeOffline(page, origin);
        const editorFiles = new Set();
        page.on("request", (r) => {
            const { origin: from, pathname } = new URL(r.url());
            if (from !== origin || !pathname.endsWith(".js")) return;
            const source = readFileSync(join(PUBLIC_DIR, pathname), "utf8");
            if (source.includes("w-md-editor")) editorFiles.add(pathname);
        });
        await page.goto(`${origin}/mint/`, { waitUntil: "domcontentloaded" });
        // Retried, because a choice made before hydration is lost.
        await waitUntil(
            async () => {
                await page.locator("#content").selectOption("text/plain");
                return (await page.locator("textarea.textarea").count()) === 1;
            },
            { label: "the plain text editor" }
        );
        await page.locator("textarea.textarea").fill("# Kept");
        assert.deepEqual([...editorFiles], []);

        await page.locator("#content").selectOption("text/markdown");
        await page.locator(".w-md-editor h1").waitFor();
        assert.equal(editorFiles.size, 1);
        assert.equal(await page.locator(".w-md-editor textarea").inputValue(), "# Kept");
    } finally {
        await context.close();
    }
});

// routeOffline answers every eth_call with zero, which makes lastTokenId 0 and
// leaves the discovery window empty — a ceiling measured that way counts a
// marketplace that scans nothing. Three tokens exist on chain 207, so that is
// what the stub reports.
const TOKEN_COUNT = 3;
const lastTokenIdAnswers = () =>
    chainAnswers([
        { to: "text", fn: "lastTokenId", returns: [TOKEN_COUNT] },
        { to: "image", fn: "lastTokenId", returns: [TOKEN_COUNT] },
    ]);

/** Open a route and wait until chain traffic stops, counting RPC calls by method. */
async function countRpc(path, { wallet = false, answers = null } = {}) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const byMethod = {};
    let total = 0;
    let lastAt = Date.now();
    page.on("request", (r) => {
        if (!r.url().includes("rpc.vinuchain.org") || r.method() !== "POST") return;
        const method = JSON.parse(r.postData() || "{}").method ?? "unknown";
        byMethod[method] = (byMethod[method] ?? 0) + 1;
        total += 1;
        lastAt = Date.now();
    });

    // Playwright answers preflights itself here, so they cannot be counted. What
    // decides whether the browser reuses one is the call's cache mode.
    await page.addInitScript(() => {
        window.__rpcCacheModes = [];
        const send = window.fetch;
        window.fetch = (input, init) => {
            const request = new Request(input, init);
            if (request.url.includes("rpc.vinuchain.org")) {
                window.__rpcCacheModes.push(request.cache);
            }
            return send(input, init);
        };
    });

    const table = { ...lastTokenIdAnswers(), ...(answers ?? {}) };
    await routeOffline(page, origin, {
        rpc: { eth_call: (body) => answerCall(table, body) },
    });
    if (wallet) await installMockWallet(page, { chain: { answers: table } });
    await page.goto(`${origin}${path}`, { waitUntil: "domcontentloaded" });
    if (wallet) await connectWallet(page);

    // Quiet-period wait: a fixed sleep either truncates the scan or pads every
    // run, and both make the count meaningless.
    const deadline = Date.now() + 90000;
    do {
        await page.waitForTimeout(500);
    } while (Date.now() - lastAt < 2000 && Date.now() < deadline);

    const heap = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? null);
    const cacheModes = await page.evaluate(() => [...new Set(window.__rpcCacheModes)]);
    const walletCalls = wallet
        ? await page.evaluate(() => window.__walletCalls?.length ?? 0)
        : 0;
    await context.close();
    return { total, byMethod, heap, walletCalls, cacheModes };
}

// Ceilings measured on this build, offline, with the stubs above. They gate the
// shape of the scan, not its speed: the defect class is a change that still
// calls queryFilterChunked but starts a fresh pass per token or per filter,
// which every existing source-text assertion passes.
//
// /media/ is absent on purpose: it is the brand media kit and reads no chain
// state (1 call), so a budget on it would assert nothing. The spec's
// "metadata and media" is the token page, which is what /nft/ measures here.
// Measured 2026-12-26: / 14, /marketplace/ and /address/ 126 (125 eth_getLogs,
// one per range for all three contracts together), /activity/ 384 (375
// eth_getLogs, one pass per contract), /nft/ 270 (250 eth_getLogs, two such
// passes). Budgets are those plus room for ordinary churn, and less than one more
// pass of 125: scanning per contract, per token or per filter goes over them.
//
// The settlement and format reads on /marketplace/ and /address/ are O(sales)
// and O(listed tokens), not O(blocks), and count zero here: routeOffline answers
// eth_getLogs with [], so the stub marketplace has no sales and no listings.
// test/indexLoader.test.mjs pins their exact counts (8 eth_call, 2 receipts)
// against the live fixture.
const RPC_CASES = [
    { path: "/", budget: 20 },
    { path: "/marketplace/", budget: 150 },
    { path: "/activity/", budget: 430 },
    { path: `/address/?address=${TEST_ACCOUNT}`, budget: 150 },
    {
        path: "/nft/?type=image&id=1",
        budget: 320,
        answers: nftPageAnswers({ nftType: "image", uri: "ipfs://bafyexample" }),
    },
];

for (const { path, budget, answers } of RPC_CASES) {
    test(`requests: ${path} stays within its RPC budget`, { skip: !hasBuild }, async () => {
        const { total, byMethod, heap, cacheModes } = await countRpc(path, { answers });
        console.log(
            `rpc ${path}: ${total} calls (budget ${budget}) ${JSON.stringify(byMethod)}` +
                (heap ? `, heap ${heap} bytes` : "")
        );
        assert.ok(
            total <= budget,
            `${path} issued ${total} RPC calls, budget ${budget}: ${JSON.stringify(byMethod)}`
        );
        assert.deepEqual(
            cacheModes,
            ["default"],
            "any other cache mode sends a CORS preflight with every call"
        );
    });
}

test("requests: connecting a wallet costs a bounded number of calls", { skip: !hasBuild }, async () => {
    const { walletCalls, total, byMethod } = await countRpc("/", { wallet: true });
    console.log(
        `wallet connect: ${walletCalls} provider calls, ${total} node calls ${JSON.stringify(byMethod)}`
    );
    assert.ok(
        walletCalls > 0,
        "no provider calls were observed — the connect path did not run, so this measures nothing"
    );
    assert.ok(
        walletCalls <= 40,
        `connecting issued ${walletCalls} provider calls, budget 40`
    );
});

// The two pages that offer to load again after a failed scan.
for (const { path, failure, button, loaded } of [
    {
        path: "/marketplace/",
        failure: ".notification.is-danger",
        button: "Refresh",
        loaded: ".marketplace-metrics",
    },
    {
        path: "/activity/",
        failure: ".nft-scan-error",
        button: "Retry",
        loaded: ".nft-history-empty",
    },
]) {
    test(`${path} says in plain words that the RPC is busy, and ${button} loads it again`, { skip: !hasBuild }, async () => {
        const context = await browser.newContext();
        try {
            const page = await context.newPage();
            await routeOffline(page, origin, { rpc: { eth_blockNumber: BLOCK } });
            let busy = true;
            await page.route("**://**", (route) =>
                busy && /eth_getLogs/.test(route.request().postData() ?? "")
                    ? route.abort()
                    : route.fallback()
            );
            await page.goto(`${origin}${path}`, { waitUntil: "domcontentloaded" });
            const text = await waitForTextMatch(
                page.locator(failure),
                /public RPC is busy/
            );
            assert.doesNotMatch(text, /[{}]|requestBody|eth_|https?:/);

            busy = false;
            await page.getByRole("button", { name: button }).click();
            await page.locator(loaded).first().waitFor();
            assert.equal(await page.locator(failure).count(), 0);
        } finally {
            await context.close();
        }
    });
}

// --- upload: IPFS pinning ---------------------------------------------------

// MEASURED against the LIVE Pinata API, through the real
// src/api/upload-ipfs.js handler — not a stub, not a client-side timing.
// Supplied by the operator who ran it, on or before 2026-09-02; the exact run
// date was not recorded, so it is stated as a bound rather than invented:
//
//     payload      round trip   status
//     1 KB           1951 ms    200
//     256 KB         2233 ms    200
//     2 MB           6123 ms    200
//     metadata       1240 ms    200
//
// 4 uploads, 0 errors. The four test objects were unpinned afterwards. The
// measurement is not repeated here and cannot be: it needs a Pinata credential,
// which this repository does not have and must never contain.
//
// NOT A BUDGET, AND DELIBERATELY NOT GATED. These are third-party wall-clock
// numbers from a service this project neither hosts nor controls; asserting a
// ceiling on them would gate Pinata's day, and the file's own rule at the top
// is to gate counted work and never wall clock. They are recorded so the cost
// of a mint can be reasoned about at all, which until now it could not.
//
// What IS controlled is the COUNT, and the count is what multiplies the numbers
// above. An image mint is image + metadata:
//
//   2 endpoint round trips  — gated in test/journeys.mint.test.mjs, which also
//                             holds a failed mint to reusing the pinned CIDs
//   1 Pinata round trip per endpoint call — gated below
//
// So a typical image mint spends ~1.2 s + ~2.2 s = ~3.4 s in Pinata, and a 2 MB
// image ~6.1 s + ~1.2 s = ~7.4 s. The 6.1 s single call is the figure that has
// to fit inside the host's per-invocation function duration limit, because the
// two calls are two separate invocations.

test("upload: one accepted upload costs exactly one Pinata round trip", async () => {
    const { ethers } = await import("ethers");
    const { default: handler } = await import("../src/api/upload-ipfs.js");

    const wallet = ethers.Wallet.createRandom();
    process.env.PINATA_API_JWT = "test-only-placeholder-not-a-credential";
    process.env.PINATA_ALLOWED_UPLOAD_ADDRESSES = wallet.address;

    const payload = { type: "json", metadata: { name: "Perf" } };
    const auth = await signUpload(wallet, payload);

    const realFetch = globalThis.fetch;
    const pinataCalls = [];
    globalThis.fetch = async (url, init) => {
        pinataCalls.push(String(url));
        return { ok: true, status: 200, text: async () => '{"IpfsHash":"QmPerf"}' };
    };

    const res = response();
    const realInfo = console.info;
    console.info = () => {};
    try {
        await handler(
            { method: "POST", headers: {}, socket: { remoteAddress: "203.0.113.9" }, body: { ...payload, auth } },
            res
        );
    } finally {
        globalThis.fetch = realFetch;
        console.info = realInfo;
    }

    assert.equal(res.statusCode, 200, `the upload was rejected, so this counted nothing: ${res.body}`);
    // The budget. Each of these costs 1.2-6.1 s of somebody else's latency, so
    // a handler that retried, or pinned twice for redundancy, would silently
    // double the slowest step of a mint with nothing to notice it.
    assert.deepEqual(pinataCalls, ["https://api.pinata.cloud/pinning/pinJSONToIPFS"]);
});

// --- upload validation ------------------------------------------------------

test("upload validation inspects headers rather than decoding", async () => {
    const { sniffImage } = await import("../src/common/imageSniff.js");
    const { uploadPayloadDigest } = await import("../src/common/uploadIntent.js");

    // A 10 MB PNG, the configured maxIpfsUploadBytes ceiling.
    const bytes = Buffer.alloc(10 * 1024 * 1024);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
    bytes.write("IHDR", 12);
    bytes.writeUInt32BE(64, 16);
    bytes.writeUInt32BE(64, 20);

    const started = performance.now();
    const sniffed = sniffImage(bytes);
    const sniffMs = performance.now() - started;
    // Times the base64 encode too, because the real upload path encodes the
    // whole file before it digests a slice of it — the encode is the cost.
    const digestStarted = performance.now();
    uploadPayloadDigest({ bytes: bytes.toString("base64").slice(0, 1024) });
    const digestMs = performance.now() - digestStarted;

    // Logged, not gated: wall clock on a shared runner measures the runner.
    console.log(
        `upload validation on 10 MB: sniff ${sniffMs.toFixed(1)}ms, base64+digest ${digestMs.toFixed(1)}ms`
    );
    assert.equal(sniffed.mediaType, "image/png");
    // The property that keeps it cheap, asserted where a timing ceiling would
    // only flake: geometry comes from the header, not from decoding pixels.
    assert.deepEqual([sniffed.width, sniffed.height], [64, 64]);
});
