#!/usr/bin/env node
/**
 * Cold-load measurements in a real browser, against the live chain 207 RPC.
 *
 *   node scripts/measure-cold-load.mjs --origin https://www.vinunft.org
 *       [--routes marketplace,address,activity,nft] [--runs 3] [--tabs 1,3]
 *       [--timeout 180] [--label before] [--out results.json]
 *
 * A route is one of the names in ROUTES or a path such as "/nft/?type=image&id=1".
 * Every run is a new headless Chromium with an empty profile, one run at a
 * time, so nothing is cached and runs never share the per-IP rate limit.
 *
 * Two peaks are reported, each the most in any rolling 1,000 ms:
 *   calls  JSON-RPC calls, from POST bodies, every element of a batch counted
 *   http   every HTTP request to the RPC, CORS preflights included
 * Both come from DevTools protocol events, because Playwright's own request
 * events leave preflights out. If any run shows none at all the script exits
 * 1: that run's `http` figure would be wrong.
 */
import { execFileSync } from "node:child_process";
import { lookup } from "node:dns/promises";
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { chromium } from "playwright";

const RPC = "https://rpc.vinuchain.org";
const RPC_HOST = new URL(RPC).host;
const WINDOW_MS = 1000;
// Between this script's own RPC calls, and between a run's end and the next.
const OWN_CALL_GAP_MS = 300;
const COOL_DOWN_MS = 5000;
// A run ends once the RPC has been quiet this long: a page that has already
// shown an error can go on sending.
const QUIET_MS = 3000;
const QUIET_LIMIT_MS = 60000;
// A tab that has shown nothing new and sent nothing for this long has given up.
const STALLED_MS = 15000;

const ROUTES = {
    marketplace: "/marketplace/",
    address: "/address/?address=0x12bd0b15d5010de455dce7944265fe1d35a84023",
    activity: "/activity/",
    nft: "/nft/?type=text&id=1",
};

const { values: args } = parseArgs({
    options: {
        origin: { type: "string", default: "https://www.vinunft.org" },
        routes: { type: "string", default: Object.keys(ROUTES).join(",") },
        runs: { type: "string", default: "3" },
        tabs: { type: "string", default: "1,3" },
        timeout: { type: "string", default: "180" },
        label: { type: "string", default: "" },
        out: { type: "string" },
    },
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Most entries of sorted `times` (ms) inside any window of WINDOW_MS. */
function peak(times) {
    let most = 0;
    for (let start = 0, end = 0; end < times.length; end++) {
        while (times[end] - times[start] >= WINDOW_MS) start++;
        most = Math.max(most, end - start + 1);
    }
    return most;
}

/**
 * What the page shows, read in the page. `data` is the route's own data, not
 * its loading text; on /nft that is the details, and `history` is separate.
 */
function readState() {
    const has = (selector) => document.querySelector(selector) !== null;
    const text = (selector) =>
        document.querySelector(selector)?.textContent.trim() ?? "";
    const error =
        text(".notification.is-danger") ||
        text(".nft-scan-error") ||
        text(".nft-history-error") ||
        text(".standard-error-body") ||
        null;

    switch (location.pathname.split("/")[1]) {
        case "marketplace":
            return { error, data: has(".marketplace-listing") };
        case "address":
            return { error, data: has(".address-profile__section .card") };
        case "activity":
            return {
                error,
                data: has('a[href*="/tx/"]') || has(".nft-history-empty"),
            };
        default: {
            const title = document.querySelector("h1.title");
            const rows = [...document.querySelectorAll(".nft-provenance dd")];
            const mint = rows[rows.length - 1]?.textContent ?? "";
            return {
                error,
                data:
                    title !== null &&
                    !title.querySelector(".react-loading-skeleton") &&
                    /Edition size:/.test(document.body.textContent) &&
                    has(".subtitle .vinunft-address"),
                history: /^block \d+|^No mint event/.test(mint.trim()),
            };
        }
    }
}

/** Records every request one tab sends to the RPC. */
async function recordRpc(page) {
    const requests = new Map();
    const session = await page.context().newCDPSession(page);
    const isRpc = (url) => URL.canParse(url) && new URL(url).host === RPC_HOST;

    session.on("Network.requestWillBeSent", (event) => {
        if (!isRpc(event.request.url)) return;
        requests.set(event.requestId, {
            at: event.timestamp * 1000,
            method: event.request.method,
            preflight: event.type === "Preflight",
            calls: event.request.postData
                ? [JSON.parse(event.request.postData)]
                      .flat()
                      .map((c) => c.method)
                : [],
            status: null,
        });
    });
    // A preflight answered 429 is a failed request to the page. Its status can
    // arrive on either event.
    const setStatus = (requestId, status) => {
        const request = requests.get(requestId);
        if (request && status) request.status = status;
    };
    session.on("Network.responseReceived", (event) =>
        setStatus(event.requestId, event.response.status)
    );
    session.on("Network.responseReceivedExtraInfo", (event) =>
        setStatus(event.requestId, event.statusCode)
    );
    await session.send("Network.enable", { maxPostDataSize: 1 << 20 });
    return requests;
}

/** Load one tab and time its states, in ms from the start of navigation. */
async function loadTab({ page, requests }, url, timeoutMs) {
    const started = performance.now();
    let sent = 0;
    let sentAt = started;
    const seen = { dataMs: null, historyMs: null, errorMs: null, error: null };
    const isNft = new URL(url).pathname.startsWith("/nft");
    await page.goto(url, { waitUntil: "commit", timeout: timeoutMs });

    while (performance.now() - started < timeoutMs) {
        const state = await page.evaluate(readState).catch(() => null);
        const now = Math.round(performance.now() - started);
        if (state?.error && seen.errorMs === null) {
            seen.errorMs = now;
            seen.error = state.error.slice(0, 200);
        }
        if (state?.data) seen.dataMs ??= now;
        if (state?.history) seen.historyMs ??= now;
        const loaded =
            seen.dataMs !== null && (!isNft || seen.historyMs !== null);
        // /nft can show an error and still finish; the other pages replace
        // their data with it.
        if (loaded || (seen.errorMs !== null && !isNft)) break;
        if (requests.size !== sent) {
            sent = requests.size;
            sentAt = performance.now();
        } else if (performance.now() - sentAt > STALLED_MS) break;
        await sleep(100);
    }
    return seen;
}

async function measure(url, tabs, timeoutMs) {
    const browser = await chromium.launch();
    try {
        const context = await browser.newContext();
        const pages = [];
        for (let i = 0; i < tabs; i++) {
            const page = await context.newPage();
            pages.push({ page, requests: await recordRpc(page) });
        }
        const loads = await Promise.all(
            pages.map((tab) => loadTab(tab, url, timeoutMs))
        );

        const count = () => pages.reduce((n, p) => n + p.requests.size, 0);
        const quietBy = Date.now() + QUIET_LIMIT_MS;
        for (let last = -1; last !== count() && Date.now() < quietBy; ) {
            last = count();
            await sleep(QUIET_MS);
        }

        const all = pages
            .flatMap(({ requests }) => [...requests.values()])
            .sort((a, b) => a.at - b.at);
        const byMethod = {};
        for (const method of all.flatMap((r) => r.calls)) {
            byMethod[method] = (byMethod[method] ?? 0) + 1;
        }
        return {
            loads,
            http: all.length,
            preflights: all.filter((r) => r.preflight || r.method === "OPTIONS")
                .length,
            calls: all.reduce((n, r) => n + r.calls.length, 0),
            byMethod,
            status429: all.filter((r) => r.status === 429).length,
            peakCalls: peak(all.flatMap((r) => r.calls.map(() => r.at))),
            peakHttp: peak(all.map((r) => r.at)),
        };
    } finally {
        await browser.close();
    }
}

/** This machine's open connections to the RPC's addresses. */
async function rpcConnections() {
    const addresses = (await lookup(RPC_HOST, { all: true })).map(
        (a) => a.address
    );
    const table = execFileSync("netstat", ["-n"], { encoding: "utf8" });
    return table
        .split(/\r?\n/)
        .filter((line) => addresses.some((address) => line.includes(address)))
        .map((line) => line.trim());
}

async function headBlock() {
    await sleep(OWN_CALL_GAP_MS);
    const response = await fetch(RPC, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "eth_blockNumber",
            params: [],
        }),
    });
    if (!response.ok)
        throw new Error(`eth_blockNumber: HTTP ${response.status}`);
    return parseInt((await response.json()).result, 16);
}

const connections = await rpcConnections();
console.log(
    `${args.label || "run"} against ${
        args.origin
    }, ${new Date().toISOString()}\n` +
        `netstat -n, connections to ${RPC_HOST} before the runs: ` +
        (connections.length ? `\n${connections.join("\n")}` : "none")
);
const head = await headBlock();
console.log(`head block ${head}\n`);

const seconds = (load, key) =>
    load[key] === null ? "-" : (load[key] / 1000).toFixed(1);
console.log(
    "| Route | Tabs | Run | Data shown (s) | History shown (s) | Error shown (s) | Calls | HTTP requests | Preflights | 429s | Peak calls/s | Peak HTTP/s |\n" +
        "|---|---|---|---|---|---|---|---|---|---|---|---|"
);

const results = [];
for (const name of args.routes.split(",")) {
    const path = ROUTES[name] ?? name;
    for (const tabs of args.tabs.split(",").map(Number)) {
        for (let run = 1; run <= Number(args.runs); run++) {
            await sleep(COOL_DOWN_MS);
            const result = await measure(
                new URL(path, args.origin).href,
                tabs,
                Number(args.timeout) * 1000
            );
            results.push({ path, tabs, run, ...result });
            const cell = (key) =>
                result.loads.map((load) => seconds(load, key)).join(" / ");
            console.log(
                `| \`${path}\` | ${tabs} | ${run} | ${cell("dataMs")} | ` +
                    `${path.startsWith("/nft") ? cell("historyMs") : ""} | ` +
                    `${cell("errorMs")} | ${result.calls} | ${result.http} | ` +
                    `${result.preflights} | ${result.status429} | ` +
                    `${result.peakCalls} | ${result.peakHttp} |`
            );
        }
    }
}

console.log("\nCalls by method, and the first error shown:");
for (const { path, tabs, run, byMethod, loads } of results) {
    const error = loads.find((load) => load.error)?.error;
    console.log(
        `${path} tabs=${tabs} run=${run}: ${JSON.stringify(byMethod)}` +
            (error ? ` error: ${error}` : "")
    );
}

if (args.out) {
    writeFileSync(
        args.out,
        JSON.stringify(
            {
                label: args.label,
                origin: args.origin,
                head,
                connections,
                results,
            },
            null,
            2
        )
    );
}

const blind = results.filter((r) => r.calls > 0 && r.preflights === 0);
if (blind.length > 0) {
    console.error(
        "No preflight was counted in these runs, so their HTTP figures are not " +
            "to be trusted: " +
            blind.map((r) => `${r.path} tabs=${r.tabs} run=${r.run}`).join(", ")
    );
    process.exitCode = 1;
}
