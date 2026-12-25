import assert from "node:assert/strict";
import test from "node:test";

const { uploadJSONToIpfs, clearUploadCache } = await import(
    "../src/common/ipfs.js"
);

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

test("a refused upload says why", async (t) => {
    t.mock.method(console, "error", () => {});
    const { walletProvider } = harness();
    globalThis.fetch = async () =>
        new Response(JSON.stringify({ error: "Upload rate limit exceeded." }), {
            status: 429,
        });

    await assert.rejects(uploadJSONToIpfs({ name: "A" }, walletProvider), (e) => {
        assert.equal(formatError(e), "Upload rate limit exceeded.");
        return true;
    });
});
