import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const ipfs = await import("../src/common/ipfs.js");
const { maybeFetchIpfs, isAllowedHttpsUrl, UnsupportedMediaSource, MediaTooLarge } =
    ipfs.default || ipfs;
const cfg = await import("../src/config.js");
const config = cfg.default || cfg;
const { checkGateway, checkGateways, findProblems, readConfig, CONTENT, PROBE_TIMEOUT_MS } =
    await import("../scripts/check-gateways.mjs");

const realFetch = globalThis.fetch;
function stubFetch(handler) {
    const calls = [];
    globalThis.fetch = async (url, init) => {
        calls.push(String(url));
        return handler(String(url), init);
    };
    return calls;
}
test.afterEach(() => {
    globalThis.fetch = realFetch;
});

const okResponse = (body = "hi", headers = {}) =>
    new Response(body, { status: 200, headers: { "content-type": "text/plain", ...headers } });

// --- source policy ----------------------------------------------------------

test("a token URI pointing at a private address is refused, and no request is made", async () => {
    // ImageNFT.mint stores any string, and this runs in the viewer's browser.
    // Fetching would probe the viewer's own network and log their address.
    const calls = stubFetch(() => okResponse());
    for (const url of [
        "http://192.168.1.1/admin",
        "http://127.0.0.1:8545/",
        "http://localhost/",
        "http://169.254.169.254/latest/meta-data/",
        "https://evil.example/track.png",
        "http://[::1]/",
    ]) {
        await assert.rejects(() => maybeFetchIpfs(url), UnsupportedMediaSource, `should refuse ${url}`);
    }
    assert.deepEqual(calls, [], "no request may be issued for a refused source");
});

test("non-http schemes are refused without a request", async () => {
    const calls = stubFetch(() => okResponse());
    for (const url of ["javascript:alert(1)", "file:///etc/passwd", "ftp://x/y", "", null, undefined]) {
        await assert.rejects(() => maybeFetchIpfs(url), UnsupportedMediaSource);
    }
    assert.deepEqual(calls, []);
});

test("data: URLs are served inline, which is how on-chain text metadata loads", async () => {
    // This previously asserted that fetch() WAS called with the data: URL, so
    // it passed while the feature was broken in production: fetch() on a data:
    // URL is governed by CSP connect-src, which does not list data:, so every
    // text NFT body was refused and the page held a permanent skeleton.
    const calls = stubFetch(() => okResponse("unused"));
    const res = await maybeFetchIpfs("data:application/json;base64,e30=");
    assert.deepEqual(await res.json(), {});
    assert.deepEqual(calls, []);
});

test("an https URL is fetched only when it is one of the configured gateways", () => {
    assert.equal(isAllowedHttpsUrl(`${config.ipfsGateways[0]}/QmX`), true);
    assert.equal(isAllowedHttpsUrl("https://evil.example/QmX"), false);
    assert.equal(isAllowedHttpsUrl("http://gateway.pinata.cloud/ipfs/QmX"), false);
    assert.equal(isAllowedHttpsUrl("not a url"), false);
});

// --- gateway resilience -----------------------------------------------------

test("ipfs:// resolves through the first working gateway", async () => {
    const calls = stubFetch(() => okResponse("image-bytes"));
    const res = await maybeFetchIpfs("ipfs://QmGatewayFirst");
    assert.equal(await res.text(), "image-bytes");
    assert.equal(calls.length, 1);
    assert.equal(calls[0], `${config.ipfsGateways[0]}/QmGatewayFirst`);
});

test("a failing gateway falls through to the next rather than blanking the image", async () => {
    const calls = stubFetch((url) => {
        if (url.startsWith(config.ipfsGateways[0])) throw new Error("gateway down");
        return okResponse("recovered");
    });
    const res = await maybeFetchIpfs("ipfs://QmGatewayFallback");
    assert.equal(await res.text(), "recovered");
    assert.equal(calls.length, 2);
});

test("every gateway failing surfaces an error instead of hanging or returning empty", async () => {
    stubFetch(() => {
        throw new Error("all down");
    });
    await assert.rejects(() => maybeFetchIpfs("ipfs://QmAllDown"), /all down/);
});

test("a non-ok gateway response is treated as a failure and falls through", async () => {
    const calls = stubFetch((url) =>
        url.startsWith(config.ipfsGateways[0])
            ? new Response("nope", { status: 504 })
            : okResponse("second")
    );
    assert.equal(await (await maybeFetchIpfs("ipfs://QmNonOk")).text(), "second");
    assert.equal(calls.length, 2);
});

test("every configured gateway is tried, in the configured order, until one answers", async () => {
    const last = config.ipfsGateways.at(-1);
    const calls = stubFetch((url) =>
        url.startsWith(last) ? okResponse("from the last") : new Response("", { status: 429 })
    );
    assert.equal(await (await maybeFetchIpfs("ipfs://QmInOrder")).text(), "from the last");
    assert.deepEqual(
        calls,
        config.ipfsGateways.map((gateway) => `${gateway}/QmInOrder`)
    );
});

/** A request that never answers, and fails only when the caller aborts it. */
const hang = (init) =>
    new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });

/** Run with other media time limits, then put the real ones back. */
async function withLimits(limits, run) {
    const { mediaFetchTimeoutMs, mediaFallbackAfterMs } = config;
    Object.assign(config, limits);
    try {
        await run();
    } finally {
        Object.assign(config, { mediaFetchTimeoutMs, mediaFallbackAfterMs });
    }
}

test("a silent gateway is given up early, but the last one gets the full limit", async () => {
    // A gateway without the file hangs. Waiting the full limit on each would
    // cost a fresh upload, which only the last gateway may have, 20 s.
    assert.ok(config.mediaFallbackAfterMs < config.mediaFetchTimeoutMs / 2);
    const last = config.ipfsGateways.at(-1);
    await withLimits({ mediaFallbackAfterMs: 20, mediaFetchTimeoutMs: 5000 }, async () => {
        const calls = stubFetch(async (url, init) => {
            if (!url.startsWith(last)) return hang(init);
            await new Promise((done) => setTimeout(done, 100));
            init.signal.throwIfAborted();
            return okResponse("slow but there");
        });
        const started = Date.now();
        assert.equal(await (await maybeFetchIpfs("ipfs://QmHangs")).text(), "slow but there");
        assert.equal(calls.length, config.ipfsGateways.length);
        // The full limit is 5 s, so a single gateway given that long fails here.
        assert.ok(Date.now() - started < 4000, "the silent gateways were not given up early");
    });
});

test("a direct gateway link has no fallback, so it gets the full limit", async () => {
    await withLimits({ mediaFallbackAfterMs: 20, mediaFetchTimeoutMs: 5000 }, async () => {
        stubFetch(async (_url, init) => {
            await new Promise((done) => setTimeout(done, 100));
            init.signal.throwIfAborted();
            return okResponse("slow but there");
        });
        const response = await maybeFetchIpfs(`${config.ipfsGateways[0]}/QmDirect`);
        assert.equal(await response.text(), "slow but there");
    });
});

test("a download that has started is not cut off by the wait for a first answer", async () => {
    await withLimits({ mediaFallbackAfterMs: 20, mediaFetchTimeoutMs: 5000 }, async () => {
        const calls = stubFetch((_url, init) => {
            const body = new ReadableStream({
                async start(controller) {
                    await new Promise((done) => setTimeout(done, 100));
                    if (init.signal.aborted) controller.error(init.signal.reason);
                    else {
                        controller.enqueue(new TextEncoder().encode("a big file"));
                        controller.close();
                    }
                },
            });
            return new Response(body, { headers: { "content-type": "text/plain" } });
        });
        assert.equal(await (await maybeFetchIpfs("ipfs://QmSlowBody")).text(), "a big file");
        assert.equal(calls.length, 1);
    });
});

test("a gateway that answers and then stalls is cut off at the full limit", async () => {
    await withLimits({ mediaFallbackAfterMs: 20, mediaFetchTimeoutMs: 60 }, async () => {
        const calls = stubFetch((url, init) =>
            url.startsWith(config.ipfsGateways[0])
                ? new Response(
                      new ReadableStream({
                          start(controller) {
                              init.signal.addEventListener("abort", () =>
                                  controller.error(init.signal.reason)
                              );
                          },
                      })
                  )
                : okResponse("the next one")
        );
        assert.equal(await (await maybeFetchIpfs("ipfs://QmStalls")).text(), "the next one");
        assert.equal(calls.length, 2);
    });
});

test("an ipfs:// path with a subpath is preserved through the gateway", async () => {
    const calls = stubFetch(() => okResponse());
    await maybeFetchIpfs("ipfs://QmSubpath/nested/file.png");
    assert.equal(calls[0], `${config.ipfsGateways[0]}/QmSubpath/nested/file.png`);
});

// --- size limits ------------------------------------------------------------

test("a declared Content-Length over the cap is rejected before reading the body", async () => {
    stubFetch(() =>
        new Response("x", {
            status: 200,
            headers: { "content-length": String(config.maxMediaFetchBytes + 1) },
        })
    );
    await assert.rejects(() => maybeFetchIpfs("ipfs://QmBig"), MediaTooLarge);
});

test("a body exceeding the cap is rejected even when Content-Length lies", async () => {
    const oversized = new Uint8Array(config.maxMediaFetchBytes + 1024);
    stubFetch(() => new Response(oversized, { status: 200 }));
    await assert.rejects(() => maybeFetchIpfs("ipfs://QmLiar"), MediaTooLarge);
});

test("an oversized response is not retried against every other gateway", async () => {
    // Too large is a property of the content, not the gateway; retrying would
    // just download it again.
    const calls = stubFetch(
        () =>
            new Response("x", {
                status: 200,
                headers: { "content-length": String(config.maxMediaFetchBytes + 1) },
            })
    );
    await assert.rejects(() => maybeFetchIpfs("ipfs://QmBig"), MediaTooLarge);
    assert.equal(calls.length, 1);
});

test("content within the cap passes through with its body intact", async () => {
    const payload = "a".repeat(1024);
    stubFetch(() => okResponse(payload));
    assert.equal(await (await maybeFetchIpfs("ipfs://QmSmall")).text(), payload);
});

// --- timeout ----------------------------------------------------------------

test("a request carries an abort signal so a hanging gateway cannot stall forever", async () => {
    let sawSignal = false;
    stubFetch((_url, init) => {
        sawSignal = init?.signal instanceof AbortSignal;
        return okResponse();
    });
    await maybeFetchIpfs("ipfs://QmSignal");
    assert.equal(sawSignal, true);
    assert.ok(config.mediaFetchTimeoutMs > 0 && config.mediaFetchTimeoutMs <= 30000);
});

// ---------------------------------------------------------------------------
// data: URIs — every text NFT carries its body this way
// ---------------------------------------------------------------------------

test("maybeFetchIpfs decodes a base64 data: URI without any network call", async () => {
    const originalFetch = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = async () => {
        fetched++;
        throw new Error("network must not be reached for a data: URI");
    };
    try {
        const body = "VinuChain in a Nutshell";
        const uri = `data:text/plain;base64,${Buffer.from(body).toString("base64")}`;
        const response = await maybeFetchIpfs(uri);
        assert.equal(await response.text(), body);
        assert.equal(response.headers.get("content-type"), "text/plain");
        // fetch() on a data: URL is governed by CSP connect-src, which does not
        // list data: — going near the network is the defect, not a detail.
        assert.equal(fetched, 0);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("maybeFetchIpfs decodes a percent-encoded data: URI and preserves Unicode", async () => {
    const response = await maybeFetchIpfs("data:text/plain,caf%C3%A9%20%E2%9C%93");
    assert.equal(await response.text(), "café ✓");
});

test("maybeFetchIpfs decodes the on-chain JSON metadata shape", async () => {
    const metadata = { name: "Token", description: "on chain" };
    const uri = `data:application/json;base64,${Buffer.from(JSON.stringify(metadata)).toString("base64")}`;
    const response = await maybeFetchIpfs(uri);
    assert.deepEqual(await response.json(), metadata);
});

test("maybeFetchIpfs refuses a malformed data: URI instead of returning junk", async () => {
    await assert.rejects(
        () => maybeFetchIpfs("data:text/plain;base64,!!!not-base64!!!"),
        (e) => e.name === "UnsupportedMediaSource"
    );
    await assert.rejects(
        () => maybeFetchIpfs("data:no-comma-here"),
        (e) => e.name === "UnsupportedMediaSource"
    );
});

// --- caching and freshness --------------------------------------------------

test("the same CID is fetched once, so a card then its detail page costs one request", async () => {
    const calls = stubFetch(() => okResponse("cached-body"));
    const first = await maybeFetchIpfs("ipfs://QmCacheA");
    const second = await maybeFetchIpfs("ipfs://QmCacheA");
    assert.equal(calls.length, 1, "a second read of the same CID must not hit a gateway");
    assert.equal(await first.text(), "cached-body");
    assert.equal(await second.text(), "cached-body", "each caller needs its own readable body");
});

test("a CID already read survives every gateway going down afterwards", async () => {
    // A CID names its bytes, so this is last-known-good that cannot be stale:
    // the content behind ipfs://QmCacheB can never become something else.
    stubFetch(() => okResponse("still-here"));
    await maybeFetchIpfs("ipfs://QmCacheB");
    stubFetch(() => {
        throw new Error("all gateways down");
    });
    assert.equal(await (await maybeFetchIpfs("ipfs://QmCacheB")).text(), "still-here");
});

test("a failure is never cached, so the gateway fallback stays alive", async () => {
    // Guard, not evidence: this passes before and after the cache exists. It is
    // here because caching failures is the tempting mistake that would turn one
    // bad moment into a dead image for the rest of the session.
    stubFetch(() => {
        throw new Error("down");
    });
    await assert.rejects(() => maybeFetchIpfs("ipfs://QmCacheC"));
    stubFetch(() => okResponse("recovered later"));
    assert.equal(await (await maybeFetchIpfs("ipfs://QmCacheC")).text(), "recovered later");
});

test("images are not retained, so a grid of large pictures cannot fill the tab", async () => {
    // Guard, not evidence: also passes before the cache exists. It pins the
    // deliberate exclusion, which is decided from the content type before the
    // body is buffered.
    stubFetch(() => okResponse("png-bytes", { "content-type": "image/png" }));
    await maybeFetchIpfs("ipfs://QmCacheImage");
    stubFetch(() => {
        throw new Error("down");
    });
    await assert.rejects(() => maybeFetchIpfs("ipfs://QmCacheImage"));
});

// --- a 200 that is not the payload ------------------------------------------

test("a gateway that answers 200 with something else falls through to the next", async () => {
    // Gateways serve HTML error pages and interstitials with a 200. The loop
    // used to stop at the first HTTP success, so the caller then failed to
    // parse it OUTSIDE the loop and the remaining gateways were never tried.
    const calls = stubFetch((url) =>
        url.startsWith(config.ipfsGateways[0])
            ? okResponse("<html>rate limited</html>", { "content-type": "text/html" })
            : okResponse('{"name":"real"}', { "content-type": "application/json" })
    );

    const res = await maybeFetchIpfs("ipfs://QmInterstitial", {
        validate: async (response) => {
            const body = await response.json();
            if (!body || typeof body !== "object") throw new Error("not metadata");
        },
    });

    assert.deepEqual(await res.json(), { name: "real" });
    assert.equal(calls.length, 2, "the second gateway must be tried");
});

test("a rejected body is not cached, so a later read is not stuck with it", async () => {
    // Only successes are cached; a validated-away answer must not be one.
    let served = 0;
    stubFetch((url) => {
        served += 1;
        return url.startsWith(config.ipfsGateways[0])
            ? okResponse("<html>nope</html>")
            : okResponse('{"name":"real"}');
    });
    const validate = async (response) => {
        JSON.parse(await response.text());
    };

    await maybeFetchIpfs("ipfs://QmNotCached", { validate });
    const before = served;
    // The good answer IS cached, so no gateway is asked again.
    assert.deepEqual(await (await maybeFetchIpfs("ipfs://QmNotCached", { validate })).json(), {
        name: "real",
    });
    assert.equal(served, before, "a validated answer is cached like any other");
    assert.equal(before, 2, "anti-vacuity: the bad gateway was actually tried");
});

// --- the scheduled gateway monitor (scripts/check-gateways.mjs) --------------

// The document uri(1) names, byte for byte.
const METADATA_1 =
    '{"name":"Retro VinuChain","description":"Retro VinuChain","image":"ipfs://bafybeicrijzk4m3mv5se6yh2wdugqyhoml45kxjwlqrnnduazjmcq6srrm"}';
const GATEWAY = "https://gateway.example/ipfs";
const metadataOnly = [CONTENT[0]];
const limits = { answerWithinMs: 1000, limitMs: 1000 };
const cors = { "access-control-allow-origin": "*" };
const check = (content = metadataOnly, override = {}) =>
    checkGateway(GATEWAY, { ...limits, ...override }, content);
/** Fail the way Node's fetch does when there is no answer. */
const fail = (code, message) => {
    throw Object.assign(new TypeError("fetch failed"), { cause: { code, message } });
};

test("the monitor's pinned metadata is the real document, and it names the pinned image", async () => {
    const calls = stubFetch((_url, init) => {
        // Asked the way the site's own pages ask: a gateway may answer an
        // origin by name, or refuse one it does not like.
        assert.equal(new Headers(init.headers).get("origin"), "https://www.vinunft.org");
        return okResponse(METADATA_1, cors);
    });
    assert.equal((await check()).state, "served");
    assert.deepEqual(calls, [`${GATEWAY}/${CONTENT[0].cid}`]);
    assert.equal(JSON.parse(METADATA_1).image, `ipfs://${CONTENT[1].cid}`);

    stubFetch(() => okResponse(METADATA_1, { "access-control-allow-origin": "https://www.vinunft.org" }));
    assert.equal((await check()).state, "served", "CORS that names the site is as good as *");
});

test("an answer a browser on the site could not use, twice, makes a gateway unusable", async () => {
    const redirected = () => {
        const response = okResponse(METADATA_1, cors);
        Object.defineProperties(response, {
            redirected: { value: true },
            url: { value: `https://elsewhere.example/ipfs/${CONTENT[0].cid}` },
        });
        return response;
    };
    for (const [why, answer] of [
        ["wrong bytes", () => okResponse("<html>please wait</html>", cors)],
        ["no CORS header", () => okResponse(METADATA_1)],
        ["CORS for another site", () => okResponse(METADATA_1, { "access-control-allow-origin": "https://x.example" })],
        ["a redirect off its origin", redirected],
        ["gone", () => new Response("", { status: 410 })],
    ]) {
        const calls = stubFetch(answer);
        assert.equal((await check()).state, "unusable", why);
        assert.equal(calls.length, 2, `${why} is confirmed by a second attempt`);
    }
});

test("a gateway serves only if it has every file, and is dead only if none connects", async () => {
    for (const [image, state] of [
        [() => new Response("", { status: 504 }), "degraded"],
        [() => new Response("", { status: 404 }), "unusable"],
        [() => fail("ECONNREFUSED"), "degraded"],
    ]) {
        stubFetch((url) => (url.endsWith(CONTENT[0].cid) ? okResponse(METADATA_1, cors) : image()));
        assert.equal((await check(CONTENT)).state, state);
    }
});

test("one blip is retried, but a 429 is final", async () => {
    const then = (second) => {
        const answers = [() => fail("ECONNREFUSED"), second];
        stubFetch(() => answers.shift()());
        return check();
    };
    assert.equal((await then(() => okResponse(METADATA_1, cors))).state, "served");
    assert.equal((await then(() => new Response("", { status: 429 }))).state, "rate-limited");

    const limited = stubFetch(() => new Response("slow down", { status: 429 }));
    assert.equal((await check(CONTENT)).state, "rate-limited");
    assert.equal(limited.length, 1, "a rate limiter must not be asked again");

    const cannotHangUp = new ReadableStream({ cancel: () => Promise.reject(new Error("socket gone")) });
    stubFetch(() => new Response(cannotHangUp, { status: 429 }));
    assert.equal((await check()).state, "rate-limited", "a failed hang-up does not hide the 429");
});

test("dead and unusable need both attempts to agree, and the log keeps both", async () => {
    for (const pair of [
        [() => new Response("", { status: 504 }), () => fail("ECONNREFUSED")],
        [() => fail("ECONNREFUSED"), () => okResponse("<html>", cors)],
    ]) {
        stubFetch(() => pair.shift()());
        const { state, files } = await check();
        assert.equal(state, "degraded");
        assert.match(files[0].detail, /ECONNREFUSED/);
        assert.match(files[0].detail, /HTTP (504|200)/);
    }
});

test("a host that never connects is dead, one that drops the connection or is slow is not", async () => {
    const codes = ["ENOTFOUND", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT", "CERT_HAS_EXPIRED"];
    for (const code of codes) {
        stubFetch(() => fail(code));
        assert.equal((await check()).state, "dead", code);
    }
    const dropsMidway = () => {
        const body = new ReadableStream({
            start: (controller) =>
                controller.error(Object.assign(new TypeError("terminated"), { cause: { code: "ENOTFOUND" } })),
        });
        return new Response(body, { headers: cors });
    };
    for (const [why, answer] of [
        ["reset", () => fail("ECONNRESET")],
        ["closed while asking", () => fail("EPIPE")],
        ["not valid HTTP", () => fail("HPE_INVALID_CONSTANT")],
        ["closed without an answer", () => fail("UND_ERR_SOCKET")],
        ["a redirect loop", () => fail(undefined, "redirect count exceeded")],
        ["lost during the download", dropsMidway],
    ]) {
        stubFetch(answer);
        assert.equal((await check()).state, "degraded", why);
    }
    // Node gives up on connecting after 10 s (undici's default, checked about
    // every half second). Aborting before that would report it as slow.
    assert.ok(PROBE_TIMEOUT_MS >= 12000);

    stubFetch((_url, init) => hang(init));
    // AbortSignal.timeout() is unref'd, so without a live handle Node would
    // exit before it fires.
    const alive = setInterval(() => {}, 1000);
    try {
        assert.equal((await check(metadataOnly, { probeTimeoutMs: 20 })).state, "degraded");
    } finally {
        clearInterval(alive);
    }
});

test("the right bytes too late for the app do not count as serving", async () => {
    for (const late of [{ answerWithinMs: 20 }, { limitMs: 20 }]) {
        stubFetch(async () => {
            await new Promise((done) => setTimeout(done, 60));
            return okResponse(METADATA_1, cors);
        });
        const { state, files } = await check(metadataOnly, late);
        assert.equal(state, "degraded");
        assert.match(files[0].detail, /too slow for the app/);
    }
});

test("the monitor holds each gateway to the limits the app gives it in that place", async () => {
    assert.deepEqual(readConfig(), {
        gateways: config.ipfsGateways,
        limitMs: config.mediaFetchTimeoutMs,
        fallbackAfterMs: config.mediaFallbackAfterMs,
    });

    const answerAfter = (ms) =>
        stubFetch(async () => {
            await new Promise((done) => setTimeout(done, ms));
            return okResponse(METADATA_1, cors);
        });
    const states = async (limitMs, fallbackAfterMs) => {
        const gateways = ["a", "b", "c"].map((name) => `https://${name}.example/ipfs`);
        const results = await checkGateways({ gateways, limitMs, fallbackAfterMs }, metadataOnly);
        return results.map((r) => r.state);
    };
    answerAfter(100);
    assert.deepEqual(await states(5000, 20), ["degraded", "degraded", "served"]);
    assert.deepEqual(await states(5000, 4000), ["served", "served", "served"]);
    assert.deepEqual(await states(20, 20), ["degraded", "degraded", "degraded"]);
});

test("the monitor fails on fewer than two serving, and on any single bad gateway", () => {
    const results = (...states) => states.map((state) => ({ gateway: `gw-${state}`, state }));

    assert.deepEqual(findProblems(results("served", "served", "served")), []);
    assert.deepEqual(
        findProblems(results("served", "served", "degraded")),
        [],
        "one outage with a working fallback is not a page"
    );

    for (const [states, problems] of [
        [["served", "degraded", "degraded"], [/only 1 of 3/]],
        [["degraded", "degraded"], [/only 0 of 2/]],
        [["served", "served", "rate-limited"], [/gw-rate-limited answered HTTP 429/]],
        [["served", "served", "unusable"], [/gw-unusable answered twice/]],
        [["served", "served", "dead"], [/gw-dead did not answer/]],
        [["served", "rate-limited"], [/only 1 of 2/, /gw-rate-limited answered HTTP 429/]],
    ]) {
        const found = findProblems(results(...states));
        assert.equal(found.length, problems.length, found.join("\n"));
        problems.forEach((pattern, i) => assert.match(found[i], pattern));
    }
});

test("the monitor command exits 1 on a problem and 0 without one, also through a symlink", () => {
    // The whole point of the monitor is its exit code, so run the real command
    // with only the network replaced.
    const dir = mkdtempSync(join(tmpdir(), "check-gateways-"));
    const preload = (name, source) => {
        writeFileSync(join(dir, name), source);
        return pathToFileURL(join(dir, name)).href;
    };
    const limited = preload(
        "limited.mjs",
        `globalThis.fetch = async () => new Response("", { status: 429 });`
    );
    // The pinned image is 1.6 MB, so instead of its bytes this answers with the
    // pinned hash and makes sha256 the identity.
    const healthy = preload(
        "healthy.mjs",
        `import crypto from "node:crypto";
        import { syncBuiltinESMExports } from "node:module";
        const pins = ${JSON.stringify(Object.fromEntries(CONTENT.map((f) => [f.cid, f.sha256])))};
        crypto.createHash = () => ({ update(body) { this.body = body; return this; }, digest() { return String(this.body); } });
        syncBuiltinESMExports();
        globalThis.fetch = async (url) =>
            new Response(pins[url.split("/").at(-1)], { headers: { "access-control-allow-origin": "*" } });`
    );
    try {
        // A junction on Windows (no privilege needed), a symlink elsewhere.
        symlinkSync(resolve("scripts"), join(dir, "scripts"), "junction");
        for (const scripts of ["scripts", join(dir, "scripts")]) {
            const run = (stub) =>
                spawnSync(
                    process.execPath,
                    ["--import", stub, join(scripts, "check-gateways.mjs")],
                    { encoding: "utf8" }
                );
            const bad = run(limited);
            assert.equal(bad.status, 1, bad.stderr);
            for (const gateway of config.ipfsGateways) assert.ok(bad.stderr.includes(gateway));
            assert.match(bad.stderr, /FAIL: .*answered HTTP 429/);

            const good = run(healthy);
            assert.equal(good.status, 0, good.stderr);
            const n = config.ipfsGateways.length;
            assert.ok(good.stdout.includes(`${n}/${n} configured IPFS gateways served`), good.stdout);
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
