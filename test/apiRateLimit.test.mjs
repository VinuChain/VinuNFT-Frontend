import assert from "node:assert/strict";
import test from "node:test";
import { response } from "./helpers/browserHarness.mjs";

const { applyApiRateLimit, clientKey, parseBody, sendJson } = await import(
    "../src/common/apiRateLimit.js"
);
const load = async (name) => (await import(`../src/api/${name}.js`)).default;

/**
 * Every endpoint behind the in-memory limiter: how many requests one client may
 * make in a window, how long that is, and the cheapest request that is counted
 * with its answer.
 */
const ENDPOINTS = [
    {
        name: "client-error",
        limit: 20,
        windowMs: 60000,
        request: { method: "POST", body: "{" },
        answer: 400,
    },
    {
        name: "wanbridge-create-tx",
        limit: 30,
        windowMs: 60000,
        request: { method: "POST", body: {} },
        answer: 400,
    },
    {
        name: "wanbridge-quota-and-fee",
        limit: 120,
        windowMs: 60000,
        request: { method: "GET", query: {} },
        answer: 400,
    },
    {
        name: "wanbridge-token-pairs",
        limit: 120,
        windowMs: 60000,
        request: { method: "GET", query: {} },
        answer: 200,
    },
];

for (const { name, limit, windowMs, request, answer } of ENDPOINTS) {
    test(`${name} refuses a client past its limit until the window ends`, async (t) => {
        // Only the date stops, so the window ends when the test says so.
        t.mock.timers.enable({ apis: ["Date"], now: 0 });
        t.mock.method(globalThis, "fetch", async () =>
            Response.json({ success: true, data: [] })
        );
        const handler = await load(name);
        const statusFor = async (remoteAddress) => {
            const res = response();
            await handler(
                { headers: {}, socket: { remoteAddress }, ...request },
                res
            );
            return res.statusCode;
        };
        const client = "203.0.113.1";

        for (let call = 1; call <= limit; call++) {
            assert.equal(await statusFor(client), answer, `call ${call}`);
        }
        assert.equal(await statusFor(client), 429);
        assert.equal(await statusFor("203.0.113.2"), answer, "another client");

        t.mock.timers.tick(windowMs - 1);
        assert.equal(await statusFor(client), 429);
        t.mock.timers.tick(1);
        assert.equal(await statusFor(client), answer);
    });
}

/** One call straight to the limiter: whether it is allowed, and the headers. */
function limited(remoteAddress, options) {
    const res = response();
    const request = { headers: {}, socket: { remoteAddress } };
    return {
        allowed: applyApiRateLimit(request, res, options),
        headers: res.headers,
    };
}

test("the headers give the limit, what is left of it and when the window ends", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 0 });
    const options = { keyPrefix: "headers", limit: 2, windowMs: 1500 };
    const call = () => limited("203.0.113.1", options);

    // The end of the window is in whole seconds, rounded up.
    assert.deepEqual(call(), {
        allowed: true,
        headers: {
            "x-ratelimit-limit": "2",
            "x-ratelimit-remaining": "1",
            "x-ratelimit-reset": "2",
        },
    });
    call();
    // A later call does not move the end.
    t.mock.timers.tick(1000);
    assert.deepEqual(call(), {
        allowed: false,
        headers: {
            "x-ratelimit-limit": "2",
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": "2",
        },
    });
});

test("many other clients push out an expired client, but not one over its limit", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 0 });
    const options = { keyPrefix: "cleanup", limit: 1, windowMs: 1000 };
    // The list of clients is private to the module, so watch what it deletes.
    const deleted = t.mock.method(Map.prototype, "delete").mock;

    limited("203.0.113.1", options);
    t.mock.timers.tick(1000);
    limited("203.0.113.2", options);
    assert.equal(limited("203.0.113.2", options).allowed, false);

    for (let i = 0; i < 500; i++) limited(`other-${i}`, options);

    assert.equal(limited("203.0.113.2", options).allowed, false);
    assert.deepEqual(
        deleted.calls
            .map((call) => String(call.arguments[0]))
            .filter((key) => key.startsWith("cleanup:")),
        ["cleanup:socket:203.0.113.1"]
    );
});

// With spaces and an empty last entry, neither of which is part of an address.
const FORWARDED = { "x-forwarded-for": " 198.51.100.1 , 198.51.100.2, " };
const TRUSTED = { TRUSTED_CLIENT_IP_HEADER: "X-Client-IP" };
const VERCEL = { VERCEL: "1" };

for (const [what, env, headers, socket, key] of [
    [
        "the trusted header, even on Vercel",
        { ...TRUSTED, ...VERCEL },
        { ...FORWARDED, "x-client-ip": "198.51.100.3, 198.51.100.4" },
        "10.0.0.1",
        "trusted:x-client-ip:198.51.100.3",
    ],
    [
        "a trusted header the request does not have",
        TRUSTED,
        {},
        "203.0.113.1",
        "socket:203.0.113.1",
    ],
    [
        "the first forwarded address on Vercel",
        VERCEL,
        FORWARDED,
        "10.0.0.1",
        "vercel:198.51.100.1",
    ],
    [
        "a repeated header on Vercel",
        VERCEL,
        { "x-forwarded-for": ["198.51.100.1", "198.51.100.2"] },
        "10.0.0.1",
        "vercel:198.51.100.1",
    ],
    [
        "a repeated header behind a private address",
        {},
        { "x-forwarded-for": ["198.51.100.1", "198.51.100.2"] },
        "10.0.0.1",
        "proxy:10.0.0.1:198.51.100.2",
    ],
    [
        "nothing forwarded on Vercel",
        VERCEL,
        {},
        "203.0.113.1",
        "socket:203.0.113.1",
    ],
    ...[
        "10.0.0.1",
        "127.0.0.1",
        "172.16.0.1",
        "172.31.0.1",
        "192.168.0.1",
        "::1",
        "::ffff:10.0.0.1",
        "fc00::1",
        "fd00::1",
    ].map((socket) => [
        `the last forwarded address behind ${socket}`,
        {},
        FORWARDED,
        socket,
        `proxy:${socket}:198.51.100.2`,
    ]),
    ...[
        "203.0.113.1",
        "172.15.0.1",
        "172.32.0.1",
        "192.169.0.1",
        "198.18.0.1",
        "203.168.0.1",
        "::ffff:203.0.113.1",
        "2001:db8::1",
    ].map((socket) => [
        `the public address ${socket}, whatever was forwarded`,
        {},
        FORWARDED,
        socket,
        `socket:${socket}`,
    ]),
    [
        "a private address with nothing forwarded",
        {},
        {},
        "10.0.0.1",
        "socket:10.0.0.1",
    ],
    ["no address at all", {}, FORWARDED, undefined, "socket:unknown"],
]) {
    test(`the key for ${what}`, (t) => {
        const names = ["TRUSTED_CLIENT_IP_HEADER", "VERCEL"];
        const previous = names.map((name) => process.env[name]);
        const set = (name, value) => {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        };
        t.after(() => names.forEach((name, i) => set(name, previous[i])));
        names.forEach((name) => set(name, env[name]));

        assert.equal(
            clientKey({ headers, socket: { remoteAddress: socket } }),
            key
        );
    });
}

test("a request with no socket is still counted", () => {
    assert.equal(clientKey({ headers: {} }), "socket:unknown");
});

test("a JSON body is parsed, no body is an empty object, and a bad one is null", () => {
    assert.deepEqual(parseBody({ body: '{"a":1}' }), { a: 1 });
    assert.deepEqual(parseBody({ body: { a: 1 } }), { a: 1 });
    assert.deepEqual(parseBody({}), {});
    assert.equal(parseBody({ body: "{" }), null);
});

test("an answer is JSON with its status and content type", () => {
    const res = response();
    sendJson(res, 429, { error: "no" });
    assert.equal(res.statusCode, 429);
    assert.equal(res.headers["content-type"], "application/json");
    assert.equal(res.body, '{"error":"no"}');
});
