import assert from "node:assert/strict";
import test from "node:test";

const { uploadFileToIpfs, uploadJSONToIpfs, clearUploadCache } = await import(
    "../src/common/ipfs.js"
);
const { default: config } = await import("../src/config.js");

const { formatError } = await import("../src/common/error.js");

const realFetch = globalThis.fetch;

function harness() {
    const calls = { uploads: 0, signatures: 0 };

    globalThis.fetch = async () => {
        calls.uploads += 1;
        return {
            ok: true,
            json: async () => ({ IpfsHash: `Qm${calls.uploads}` }),
        };
    };

    const walletProvider = {
        getSigner: () => ({
            getAddress: async () => `0x${"12".repeat(20)}`,
            signMessage: async () => {
                calls.signatures += 1;
                return `0x${"ab".repeat(65)}`;
            },
        }),
    };

    return { calls, walletProvider };
}

test.beforeEach(() => clearUploadCache());
test.afterEach(() => {
    globalThis.fetch = realFetch;
});

test("re-uploading the same payload reuses the CID, spending no signature", async () => {
    const { calls, walletProvider } = harness();
    const metadata = { name: "A", description: "B", image: "ipfs://x" };

    const first = await uploadJSONToIpfs(metadata, walletProvider);
    const second = await uploadJSONToIpfs({ ...metadata }, walletProvider);

    assert.equal(first, second);
    assert.equal(calls.uploads, 1);
    assert.equal(calls.signatures, 1);
});

test("a different payload is a different upload", async () => {
    const { calls, walletProvider } = harness();

    await uploadJSONToIpfs({ name: "A" }, walletProvider);
    await uploadJSONToIpfs({ name: "B" }, walletProvider);

    assert.equal(calls.uploads, 2);
});

test("clearing the cache makes the next upload real again", async () => {
    const { calls, walletProvider } = harness();

    await uploadJSONToIpfs({ name: "A" }, walletProvider);
    clearUploadCache();
    await uploadJSONToIpfs({ name: "A" }, walletProvider);

    assert.equal(calls.uploads, 2);
});

test("an upload service that cannot be reached is not called a busy RPC", async (t) => {
    t.mock.method(console, "error", () => {});
    const { walletProvider } = harness();
    globalThis.fetch = async () => {
        throw new TypeError("Failed to fetch");
    };

    await assert.rejects(uploadJSONToIpfs({ name: "A" }, walletProvider), (e) => {
        assert.match(formatError(e), /^The upload service could not be reached/);
        return true;
    });
});

for (const [body, shown, status = 429] of [
    ['{"error":"Upload rate limit exceeded."}', "Upload rate limit exceeded."],
    // Not the RPC's own words, and not the wallet's.
    ['{"error":"Too many requests"}', "Too many requests"],
    ['{"error":"Request timed out"}', "Request timed out"],
    ['{"error":"user denied"}', "user denied"],
    [
        "Request Entity Too Large\n\nFUNCTION_PAYLOAD_TOO_LARGE",
        "This file is too large for the upload service.",
        413,
    ],
    // Pinata's answers are passed through as they are.
    [
        '{"error":{"reason":"INVALID_CREDENTIALS","details":"No key"}}',
        "The upload service refused this file. Try again later.",
    ],
    [
        "<html><h1>502 Bad Gateway</h1></html>",
        "The upload service refused this file. Try again later.",
    ],
]) {
    test(`a refused upload says "${shown}" for ${JSON.stringify(body)}`, async (t) => {
        t.mock.method(console, "error", () => {});
        const { walletProvider } = harness();
        globalThis.fetch = async () => new Response(body, { status });

        await assert.rejects(
            uploadJSONToIpfs({ name: "A" }, walletProvider),
            (e) => {
                assert.equal(formatError(e), shown);
                return true;
            }
        );
    });
}

// Vercel refuses a larger request body with a 413 before the endpoint runs.
const HOST_BODY_LIMIT = 4_500_000;

test("an image at the limit is sent, in a body the host accepts", async () => {
    const { calls, walletProvider } = harness();
    const answer = globalThis.fetch;
    let sent = 0;
    globalThis.fetch = async (url, options) => {
        sent = options.body.length;
        return answer();
    };
    const image = new File([new Uint8Array(config.maxIpfsUploadBytes)], "a.png", {
        type: "image/png",
    });

    await uploadFileToIpfs(image, walletProvider);

    assert.equal(calls.signatures, 1);
    assert.ok(sent > 4 * 1024 * 1024 && sent < HOST_BODY_LIMIT, `sent ${sent}`);
});

test("an image over the limit is refused before the wallet is asked to sign", async () => {
    const { calls, walletProvider } = harness();
    const image = new File([new Uint8Array(config.maxIpfsUploadBytes + 1)], "a.png");

    await assert.rejects(
        uploadFileToIpfs(image, walletProvider),
        /larger than the configured IPFS upload limit/
    );
    assert.deepEqual(calls, { uploads: 0, signatures: 0 });
});

for (const [status, shown] of [
    [200, "The upload service could not be reached. Try again."],
    [502, "The upload service refused this file. Try again later."],
]) {
    test(`an upload answer cut off after its ${status} is not called a busy RPC`, async (t) => {
        t.mock.method(console, "error", () => {});
        const { walletProvider } = harness();
        // What Chromium throws when the connection drops before the body.
        const cutOff = async () => {
            throw new TypeError("Failed to fetch");
        };
        globalThis.fetch = async () => ({
            ok: status === 200,
            status,
            text: cutOff,
            json: cutOff,
        });

        await assert.rejects(
            uploadJSONToIpfs({ name: "A" }, walletProvider),
            (e) => {
                assert.equal(formatError(e), shown);
                return true;
            }
        );
    });
}
