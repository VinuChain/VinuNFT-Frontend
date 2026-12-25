#!/usr/bin/env node
/**
 * IPFS gateway probe for the scheduled monitor.
 *
 * config.ipfsGateways is both the fallback order for resolving ipfs:// URIs
 * and the allowlist of hosts the app will fetch token media from at all, so a
 * dead entry is a live media outage and a CSP connect-src origin pointing at
 * whatever an NXDOMAIN-hijacking resolver hands back.
 *
 * "Serves" means what the browser needs: the exact bytes of ImageNFT #1's
 * metadata and image, readable cross-origin, without leaving the gateway's own
 * origin, inside the app's own time limits. A 200 on its own proves none of
 * that — gateways answer 200 with interstitials.
 *
 * It exits 1 when fewer than MIN_SERVING gateways serve, because then there is
 * no working fallback, and when any single gateway is:
 *
 *   rate-limited  it answered 429. ipfs.io did that on every run for weeks
 *                 while this script only logged it, and the config still counted
 *                 it as a fallback
 *   unusable      it answered twice with something no retry fixes: a 4xx, the
 *                 wrong bytes, no CORS access, or a redirect off its origin. The
 *                 app does not check hashes, so wrong bytes are what a viewer
 *                 would see
 *   dead          it never connected, twice: the origin is not the project the
 *                 allowlist claims it is
 *
 * Anything else is "degraded": a 5xx, a dropped connection, or too slow. While
 * enough others serve, that is a third party's bad afternoon, so it is logged
 * and does not fail.
 *
 * Deliberately NOT wired into verify:deployed: that gate blocks every pull
 * request and must not take a hard dependency on third-party availability.
 *
 * Read-only. Usage: node scripts/check-gateways.mjs
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const MIN_SERVING = 2;

// Longer than the 10 s Node's fetch takes to give up on connecting, or our own
// abort would come first and a host that never connects would look merely slow.
export const PROBE_TIMEOUT_MS = 15000;

// The origin the app is served from. A gateway may answer it by name instead of
// with `*`, so the probe has to ask as the site does.
const SITE_ORIGIN = "https://www.vinunft.org";

// uri(1) on ImageNFT and the image that document names. sha256 is of the file
// bytes, so a gateway answering 200 with anything else does not count.
export const CONTENT = [
    {
        name: "metadata",
        cid: "bafkreidiv3wq7rvv4sqsthuu7mqoyf7mmmlocmqo2dogpd6v5hfl42bfoy",
        sha256: "68aeed0fc6b5e4a1299e94fb20ec17ec6316e1320ed0dc678fd5e9cabe682576",
    },
    {
        name: "image",
        cid: "bafybeicrijzk4m3mv5se6yh2wdugqyhoml45kxjwlqrnnduazjmcq6srrm",
        sha256: "2792bd1aa8ccca980500a349c8cc9c68955953159500e89da3a99058ea9224bf",
    },
];

export function readConfig() {
    const source = readFileSync(resolve(root, "src/config.js"), "utf8");
    const read = (name, pattern) => {
        const found = source.match(pattern);
        if (!found) throw new Error(`check-gateways: could not read ${name} from src/config.js`);
        return found[1];
    };
    return {
        gateways: [
            ...read("ipfsGateways", /ipfsGateways:\s*\[([\s\S]*?)\]/).matchAll(/"([^"]+)"/g),
        ].map((m) => m[1]),
        limitMs: Number(read("mediaFetchTimeoutMs", /mediaFetchTimeoutMs:\s*(\d+)/)),
        fallbackAfterMs: Number(read("mediaFallbackAfterMs", /mediaFallbackAfterMs:\s*(\d+)/)),
    };
}

// Codes for a connection that was made and then lost: the host is there. Any
// other code means there was no connection (DNS, refused, timed out, bad TLS).
const DROPPED = /^(ECONNRESET|EPIPE|HPE_\w+|UND_ERR_(?!CONNECT_TIMEOUT)\w+)$/;

/** One request for one file, judged the way the app's browser would. */
async function probe(gateway, { cid, sha256 }, { answerWithinMs, limitMs, probeTimeoutMs }) {
    const started = Date.now();
    const elapsed = () => Date.now() - started;
    const verdict = (state, detail) => ({ state, detail: `${detail} in ${elapsed()}ms` });
    let answered = false;

    try {
        const res = await fetch(`${gateway}/${cid}`, {
            headers: { Origin: SITE_ORIGIN },
            signal: AbortSignal.timeout(probeTimeoutMs),
        });
        answered = true;
        const answeredMs = elapsed();
        const without = async (state, detail) => {
            // The verdict is already known, so a failure to hang up changes nothing.
            await res.body?.cancel().catch(() => {});
            return verdict(state, detail);
        };

        if (res.status === 429) return without("rate-limited", "HTTP 429");
        if (!res.ok) return without(res.status >= 500 ? "degraded" : "unusable", `HTTP ${res.status}`);
        if (res.redirected && new URL(res.url).origin !== new URL(gateway).origin) {
            return without("unusable", `redirected off its origin to ${new URL(res.url).origin}`);
        }
        const allowed = res.headers.get("access-control-allow-origin");
        if (allowed !== "*" && allowed !== SITE_ORIGIN) {
            return without("unusable", `HTTP ${res.status} without CORS access for ${SITE_ORIGIN}`);
        }

        const body = Buffer.from(await res.arrayBuffer());
        if (createHash("sha256").update(body).digest("hex") !== sha256) {
            return verdict("unusable", `HTTP ${res.status} with the wrong ${body.length} bytes`);
        }
        if (answeredMs > answerWithinMs || elapsed() > limitMs) {
            return verdict("degraded", `HTTP ${res.status}, too slow for the app,`);
        }
        return verdict("served", `HTTP ${res.status}`);
    } catch (e) {
        // Our own abort carries no code. It proves slowness, not death; a
        // connect-stage failure (no A record, refused, hijack IP that never
        // completes) proves death.
        const code = e.cause?.code;
        return verdict(
            answered || !code || DROPPED.test(code) ? "degraded" : "dead",
            code ?? e.cause?.message ?? String(e)
        );
    }
}

/**
 * Probe one gateway for every file. A failure is retried once, and only counts
 * as unusable or dead if both attempts agree: a single blip is not evidence
 * that a gateway belongs out of the config. A 429 is not retried. It already
 * fails the run, and asking again is what it asked us not to do.
 */
export async function checkGateway(gateway, limits, content = CONTENT) {
    const options = { probeTimeoutMs: PROBE_TIMEOUT_MS, ...limits };
    const settled = ["served", "rate-limited"];
    const files = [];
    for (const file of content) {
        const first = await probe(gateway, file, options);
        let { state, detail } = first;
        if (!settled.includes(first.state)) {
            const second = await probe(gateway, file, options);
            const agreed = settled.includes(second.state) || second.state === first.state;
            state = agreed ? second.state : "degraded";
            detail = `${first.detail}, then ${second.detail}`;
        }
        files.push({ name: file.name, state, detail });
        if (state === "rate-limited") break;
    }

    const states = files.map((f) => f.state);
    const state =
        ["rate-limited", "unusable"].find((bad) => states.includes(bad)) ??
        // Only a verdict every file shares describes the gateway as a whole.
        (new Set(states).size === 1 ? states[0] : "degraded");
    return { gateway, files, state };
}

/** Probe every gateway, each under the limits the app gives it in that place. */
export function checkGateways({ gateways, limitMs, fallbackAfterMs }, content) {
    return Promise.all(
        gateways.map((gateway, i) => {
            // The app moves on early from every gateway but the last.
            const answerWithinMs = i < gateways.length - 1 ? fallbackAfterMs : limitMs;
            return checkGateway(gateway, { limitMs, answerWithinMs }, content);
        })
    );
}

/** Everything that must fail the run, as messages. Empty means healthy. */
export function findProblems(results) {
    const problems = [];
    const serving = results.filter((r) => r.state === "served").length;
    if (serving < MIN_SERVING) {
        problems.push(
            `only ${serving} of ${results.length} configured gateways served ImageNFT #1's media, ` +
                `and the app needs ${MIN_SERVING} for its fallback to exist`
        );
    }

    const advice = {
        "rate-limited":
            "answered HTTP 429. If the next run says the same, replace it in " +
            "config.ipfsGateways: it is refusing this traffic, not having an outage",
        unusable:
            "answered twice with something the app cannot use (see above). If the bytes are " +
            "wrong, remove it from config.ipfsGateways now: viewers would see them",
        dead:
            "did not answer at all on two attempts. Remove it from config.ipfsGateways: it is a " +
            "media-fetch allowlist entry and a CSP connect-src origin, so on a hijacking " +
            "resolver it allowlists whatever the hijack IP serves, not just a dead fallback",
    };
    for (const [state, text] of Object.entries(advice)) {
        const names = results.filter((r) => r.state === state).map((r) => r.gateway);
        if (names.length) problems.push(`${names.join(", ")} ${text}`);
    }
    return problems;
}

async function main() {
    const results = await checkGateways(readConfig());

    for (const { gateway, state, files } of results) {
        const detail = files.map((f) => `${f.name}: ${f.detail}`).join("; ");
        console.log(`${state.padEnd(12)} ${gateway} — ${detail}`);
    }
    console.log(
        `\n${results.filter((r) => r.state === "served").length}/${results.length} ` +
            "configured IPFS gateways served ImageNFT #1's media"
    );

    const problems = findProblems(results);
    for (const problem of problems) console.error(`FAIL: ${problem}`);
    if (problems.length) process.exitCode = 1;
}

// Real paths, as in rendered-shards.mjs: a symlinked checkout must not turn the
// monitor into a script that exits 0 without probing anything.
if (
    process.argv[1] &&
    realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
    await main();
}
