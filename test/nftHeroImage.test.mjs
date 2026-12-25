import assert from "node:assert/strict";
import test from "node:test";

const unwrap = (mod) => mod.default || mod;
const { heroImageSources, watchHeroDownload } = unwrap(
    await import("../src/common/nftInfo.js")
);
const config = unwrap(await import("../src/config.js"));

const CID = "bafybeicrijzk4m3mv5se6yh2wdugqyhoml45kxjwlqrnnduazjmcq6srrm";

// The hero's URLs are built, never probed. Anything that reaches the network
// while building them is recorded, and every test asserts there was nothing.
const realFetch = globalThis.fetch;
let requests;
test.beforeEach(() => {
    requests = [];
    globalThis.fetch = async (url) => {
        requests.push(String(url));
        return new Response("unexpected");
    };
});
test.afterEach(() => {
    globalThis.fetch = realFetch;
    assert.deepEqual(requests, [], "building hero sources must send nothing");
});

test("an ipfs image resolves to every configured gateway, in order", () => {
    assert.ok(config.ipfsGateways.length > 1, "fallback needs two gateways");
    const expected = config.ipfsGateways.map((g) => `${g}/${CID}`);
    assert.deepEqual(heroImageSources({ image: `ipfs://${CID}` }), expected);
    // The doubled form some minters store names the same file.
    assert.deepEqual(
        heroImageSources({ image: `ipfs://ipfs/${CID}` }),
        expected
    );
    assert.deepEqual(
        heroImageSources({ image: `ipfs://${CID}/art/1.png` }),
        expected.map((url) => `${url}/art/1.png`)
    );
});

test("an https image on a configured gateway passes, as the one source", () => {
    for (const gateway of config.ipfsGateways) {
        const url = `${gateway}/${CID}`;
        assert.deepEqual(heroImageSources({ image: url }), [url]);
    }
});

test("an inline data: image passes unchanged", () => {
    const url = "data:image/png;base64,iVBORw0KGgo=";
    assert.deepEqual(heroImageSources({ image: url }), [url]);
});

test("an unescaped inline SVG reaches the <img> whole", async () => {
    const svg =
        '<svg xmlns="http://www.w3.org/2000/svg">\n\t<rect fill="#f00"/>\r\n</svg>';
    const [url] = heroImageSources({
        image: `data:image/svg+xml;utf8,${svg}`,
    });
    // Node's fetch parses a data: URL by the same standard the <img> does.
    const response = await realFetch(url);
    assert.equal(await response.text(), svg);
    // Already escaped: left as it is, not escaped twice.
    const escaped = `data:image/svg+xml,${encodeURIComponent(svg)}`;
    assert.deepEqual(heroImageSources({ image: escaped }), [escaped]);
    // Line breaks inside base64 are ignored either way.
    const [wrapped] = heroImageSources({
        image: "data:image/png;base64,iVBO\nRw0K",
    });
    assert.deepEqual(
        Buffer.from(await (await realFetch(wrapped)).arrayBuffer()),
        Buffer.from("iVBORw0K", "base64")
    );
});

test("any other source throws instead of naming a URL", () => {
    const gatewayHost = new URL(config.ipfsGateways[0]).host;
    for (const image of [
        "https://evil.example/track.png",
        "http://169.254.169.254/latest/meta-data/",
        "http://127.0.0.1:8545/",
        `http://${gatewayHost}/ipfs/${CID}`,
        `https://${gatewayHost}.evil.example/ipfs/${CID}`,
        `https://${gatewayHost}@evil.example/ipfs/${CID}`,
        `//${gatewayHost}/ipfs/${CID}`,
        "javascript:alert(1)",
        "blob:https://www.vinunft.org/1",
        "/vinunft.png",
        CID,
        { evil: 1 },
    ]) {
        assert.throws(
            () => heroImageSources({ image }),
            { name: "UnsupportedMediaSource" },
            `should refuse ${JSON.stringify(image)}`
        );
    }
});

test("metadata that names no image has no sources, which is not a refusal", () => {
    for (const tokenData of [null, undefined, {}, { image: "" }]) {
        assert.equal(heroImageSources(tokenData), null);
    }
});

/**
 * The times, in ms, at which a source would be given up on, up to twice the
 * whole limit. `startsAt` is when its first bytes arrive.
 */
function givenUpAt(
    t,
    { isLast = false, startsAt = Infinity, endsAt = Infinity }
) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const times = [];
    let now = 0;
    const stop = watchHeroDownload({
        isLast,
        hasStarted: () => now >= startsAt,
        giveUp: () => {
            times.push(now);
            stop(); // what taking the <img> off the page does
        },
    });
    for (const end = 2 * config.mediaFetchTimeoutMs; now < end; ) {
        now += 100;
        if (now === endsAt) stop(); // loaded
        t.mock.timers.tick(100);
    }
    t.mock.timers.reset();
    return times;
}

test("a gateway that has sent nothing gives way early", (t) => {
    assert.ok(config.mediaFallbackAfterMs < config.mediaFetchTimeoutMs / 2);
    assert.deepEqual(givenUpAt(t, {}), [config.mediaFallbackAfterMs]);
});

test("a download that has started keeps the whole limit, and no more", (t) => {
    const startsAt = config.mediaFallbackAfterMs - 100;
    assert.deepEqual(givenUpAt(t, { startsAt }), [config.mediaFetchTimeoutMs]);
    // One byte too late is silence.
    assert.deepEqual(
        givenUpAt(t, { startsAt: config.mediaFallbackAfterMs + 100 }),
        [config.mediaFallbackAfterMs]
    );
});

test("the last gateway keeps the whole limit even while silent", (t) => {
    assert.deepEqual(givenUpAt(t, { isLast: true }), [
        config.mediaFetchTimeoutMs,
    ]);
});

test("a loaded image is never given up on", (t) => {
    for (const isLast of [false, true]) {
        assert.deepEqual(
            givenUpAt(t, { isLast, startsAt: 100, endsAt: 200 }),
            []
        );
    }
});
