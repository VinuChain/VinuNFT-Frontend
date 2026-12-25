import assert from "node:assert/strict";
import test from "node:test";
import { response } from "./helpers/browserHarness.mjs";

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
