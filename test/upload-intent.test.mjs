import assert from "node:assert/strict";
import test from "node:test";
import { ethers } from "ethers";
import {
    png,
    response,
    signUpload,
    withEnv,
} from "./helpers/browserHarness.mjs";

process.env.PINATA_MAX_UPLOADS_PER_WINDOW = "500";
process.env.PINATA_MAX_GLOBAL_UPLOADS_PER_WINDOW = "500";

const { default: handler } = await import("../src/api/upload-ipfs.js");
const { createUploadMessage, uploadPayloadDigest, canonicalJson, UPLOAD_INTENT_VERSION } =
    await import("../src/common/uploadIntent.js");

function jsonBody(metadata = {}) {
    return { type: "json", metadata: { name: "Bound NFT", ...metadata } };
}

function fileBody(overrides = {}) {
    return {
        type: "file",
        name: "art.png",
        contentType: "image/png",
        size: 4,
        data: Buffer.from("art!").toString("base64"),
        ...overrides,
    };
}

function request(body, remoteAddress = "203.0.113.10") {
    return { method: "POST", headers: {}, socket: { remoteAddress }, body };
}

// Calls must not overlap: each one puts back the globals it found.
async function post(wallet, payload, auth, onPin = () => {}) {
    const res = response();
    const { fetch } = globalThis;
    const { warn, info } = console;
    globalThis.fetch = async () => {
        onPin();
        return {
            ok: true,
            status: 200,
            text: async () => '{"IpfsHash":"QmOk"}',
        };
    };
    console.warn = () => {};
    console.info = () => {};
    try {
        await withEnv(
            {
                PINATA_API_JWT: "pinata.jwt.secret",
                PINATA_ALLOWED_UPLOAD_ADDRESSES: wallet.address,
            },
            () => handler(request({ ...payload, auth }), res)
        );
    } finally {
        console.warn = warn;
        console.info = info;
        globalThis.fetch = fetch;
    }
    return res;
}

for (const before of [undefined, "set before"]) {
    test(`post puts back what it replaces, with the settings ${
        before ?? "absent"
    }`, async () => {
        const wallet = ethers.Wallet.createRandom();
        const auth = await signUpload(wallet, jsonBody());
        const fail = () => {
            throw new Error("the request failed");
        };
        const { fetch } = globalThis;
        const { warn, info } = console;
        const settings = {
            PINATA_API_JWT: before,
            PINATA_ALLOWED_UPLOAD_ADDRESSES: before,
        };
        await withEnv(settings, async () => {
            const assertRestored = () => {
                assert.equal(globalThis.fetch, fetch);
                assert.equal(console.warn, warn);
                assert.equal(console.info, info);
                for (const [name, value] of Object.entries(settings))
                    assert.equal(process.env[name], value, name);
            };

            const accepted = await post(wallet, jsonBody(), auth);
            assert.equal(accepted.statusCode, 200);
            assertRestored();

            const rejected = await post(wallet, jsonBody(), auth, fail);
            assert.equal(rejected.statusCode, 400);
            assertRestored();

            const unreadable = Object.defineProperty({}, "type", {
                enumerable: true,
                get: fail,
            });
            await assert.rejects(post(wallet, unreadable, auth), /failed/);
            assertRestored();
        });
    });
}

test("a request that is not a POST is refused in JSON", async () => {
    const res = response();
    await handler({ method: "GET", headers: {} }, res);
    assert.equal(res.statusCode, 405);
    assert.equal(res.headers["content-type"], "application/json");
    assert.equal(res.body, '{"error":"Method not allowed"}');
});

// --- canonical digest -------------------------------------------------------

test("canonicalJson is independent of property order", () => {
    assert.equal(canonicalJson({ a: 1, b: { c: 2, d: 3 } }), canonicalJson({ b: { d: 3, c: 2 }, a: 1 }));
    assert.equal(uploadPayloadDigest({ x: 1, y: 2 }), uploadPayloadDigest({ y: 2, x: 1 }));
});

test("canonicalJson preserves array order and distinguishes different content", () => {
    assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]));
    assert.notEqual(uploadPayloadDigest(jsonBody()), uploadPayloadDigest(jsonBody({ name: "Other" })));
});

test("createUploadMessage refuses to build an unbound intent", () => {
    const full = { address: "0x1", issuedAt: "t", chainId: 207, action: "mint-image", digest: "0xd" };
    assert.ok(createUploadMessage(full).includes(`Version: ${UPLOAD_INTENT_VERSION}`));
    for (const field of Object.keys(full)) {
        assert.throws(() => createUploadMessage({ ...full, [field]: undefined }), new RegExp(field));
    }
});

// --- server enforcement -----------------------------------------------------

test("a correctly bound signature is accepted", async () => {
    const wallet = ethers.Wallet.createRandom();
    const payload = jsonBody();
    const res = await post(wallet, payload, await signUpload(wallet, payload));
    assert.equal(res.statusCode, 200);
});

test("a signature bound to different metadata is rejected", async () => {
    const wallet = ethers.Wallet.createRandom();
    const auth = await signUpload(wallet, jsonBody());
    // Same wallet, same window, tampered content — this is the replay the
    // previous address+timestamp-only signature could not detect.
    const res = await post(wallet, jsonBody({ name: "Swapped Out" }), auth);
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /does not authorise this payload/);
});

test("a signature bound to different file bytes is rejected", async () => {
    const wallet = ethers.Wallet.createRandom();
    const auth = await signUpload(wallet, fileBody());
    const res = await post(wallet, fileBody({ data: Buffer.from("evil").toString("base64") }), auth);
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /does not authorise this payload/);
});

test("action binding alone rejects a cross-action signature", async () => {
    const wallet = ethers.Wallet.createRandom();
    const payload = jsonBody();
    // Identical payload and therefore an identical digest; the *only*
    // difference is the action signed. The server derives the expected action
    // from payload.type, so this isolates action binding from digest binding.
    const auth = await signUpload(wallet, payload, { action: "mint-image" });
    const res = await post(wallet, payload, auth);
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /does not authorise this payload/);
});

test("a version-1 signature (address and timestamp only) is rejected", async () => {
    const wallet = ethers.Wallet.createRandom();
    const issuedAt = new Date().toISOString();
    const legacy = [
        "VinuNFT IPFS upload",
        `Address: ${ethers.utils.getAddress(wallet.address)}`,
        `Issued At: ${issuedAt}`,
        "Purpose: mint-image",
    ].join("\n");
    const auth = { address: wallet.address, issuedAt, signature: await wallet.signMessage(legacy) };
    const res = await post(wallet, jsonBody(), auth);
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /does not authorise this payload/);
});

test("a signature bound to another chain is rejected", async () => {
    const wallet = ethers.Wallet.createRandom();
    const payload = jsonBody();
    const auth = await signUpload(wallet, payload, { chainId: 1 });
    const res = await post(wallet, payload, auth);
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /does not authorise this payload/);
});

test("an unsupported upload type is rejected before any pinning", async () => {
    const wallet = ethers.Wallet.createRandom();
    let pinned = false;
    const auth = { address: wallet.address, issuedAt: new Date().toISOString(), signature: "0x00" };
    const res = await post(wallet, { type: "sneaky" }, auth, () => { pinned = true; });
    assert.equal(res.statusCode, 400);
    assert.equal(pinned, false);
});

// --- media type enforcement at the endpoint ---------------------------------

function filePayloadOf(bytes, contentType = "image/png", name = "art.png") {
    return {
        type: "file",
        name,
        contentType,
        size: bytes.length,
        data: bytes.toString("base64"),
    };
}

async function postFile(bytes, contentType, name) {
    const wallet = ethers.Wallet.createRandom();
    const payload = filePayloadOf(bytes, contentType, name);
    return post(wallet, payload, await signUpload(wallet, payload));
}

test("a genuine PNG declared as image/png is accepted", async () => {
    const res = await postFile(png(), "image/png");
    assert.equal(res.statusCode, 200);
});

test("an SVG is rejected even when declared as an allowed type", async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const res = await postFile(svg, "image/png", "art.png");
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /not a recognised image/);
});

test("image/svg+xml is not an accepted media type", async () => {
    const res = await postFile(png(), "image/svg+xml", "art.svg");
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /not an accepted image format/);
});

test("a GIF mislabelled as PNG is rejected as a type mismatch", async () => {
    const gif = Buffer.alloc(10);
    gif.write("GIF89a", 0, "ascii");
    gif.writeUInt16LE(1, 6);
    gif.writeUInt16LE(1, 8);
    const res = await postFile(gif, "image/png");
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /do not match the declared file type/);
});

test("an HTML polyglot named .png is rejected before pinning", async () => {
    let pinned = false;
    const wallet = ethers.Wallet.createRandom();
    const payload = filePayloadOf(Buffer.from("<!DOCTYPE html><script>alert(1)</script>"), "image/png");
    const res = await post(wallet, payload, await signUpload(wallet, payload), () => { pinned = true; });
    assert.equal(res.statusCode, 400);
    assert.equal(pinned, false, "nothing may reach Pinata");
});

test("an image whose declared geometry is a decompression bomb is rejected", async () => {
    const res = await postFile(png(60000, 60000), "image/png");
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /dimensions exceed/);
});
