import { test, mock, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { ethers } from "ethers";

const { default: config } = await import("../src/config.js");
const { v1 } = await import("../src/common/abi.js");
const { createPacer, MAX_CALLS_PER_WINDOW, MAX_IN_FLIGHT } = await import(
    "../src/common/rpcPacer.js"
);
// These tests scan from block 0, long before the contracts were there.
config.firstBlocks.v1 = { marketplace: 1 };

const { readHead, scanContracts, _resetLogCache } = await import(
    "../src/common/eventScan.js"
);

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("200 queued calls stay inside both limits, and the first goes out alone", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    try {
        const schedule = createPacer({ now: () => Date.now() });
        const dispatched = [];
        const order = [];
        let inFlight = 0;
        let mostInFlight = 0;
        let othersBeforeFirstAnswer = null;

        const calls = Array.from({ length: 200 }, (_, i) =>
            schedule(async () => {
                dispatched.push(Date.now());
                order.push(i);
                inFlight += 1;
                mostInFlight = Math.max(mostInFlight, inFlight);
                // Uneven answers, so slots free up at uneven times.
                await new Promise((resolve) =>
                    setTimeout(resolve, i === 0 ? 400 : 20 + ((i * 37) % 250))
                );
                if (i === 0) othersBeforeFirstAnswer = dispatched.length - 1;
                inFlight -= 1;
                return i;
            })
        );
        for (let ms = 0; ms < 60000 && dispatched.length < 200; ms += 10) {
            mock.timers.tick(10);
            await flush();
        }
        mock.timers.tick(1000);
        await flush();

        assert.deepEqual(
            await Promise.all(calls),
            Array.from({ length: 200 }, (_, i) => i)
        );
        assert.deepEqual(order, [...order].sort((a, b) => a - b));
        assert.equal(othersBeforeFirstAnswer, 0);
        assert.equal(mostInFlight, MAX_IN_FLIGHT);
        assert.equal(MAX_IN_FLIGHT, 4);
        assert.equal(MAX_CALLS_PER_WINDOW, 12);
        for (let i = 0; i + 12 < dispatched.length; i++) {
            const gap = dispatched[i + 12] - dispatched[i];
            assert.ok(gap >= 1000, `calls ${i} and ${i + 12} are ${gap} ms apart`);
        }
        // Anti-vacuity: the window is what held these calls back.
        assert.ok(dispatched.at(-1) < 20000, "pacing must not stall the queue");
    } finally {
        mock.timers.reset();
    }
});

test("the first call goes out alone, and its failure does not hold the others back", async () => {
    const schedule = createPacer();
    const sent = [];
    const call = (name, fails) =>
        schedule(async () => {
            sent.push(name);
            await flush();
            if (fails) throw new Error("no answer");
        }).catch(() => {});
    const first = call("a", true);
    for (const name of ["b", "c", "d", "e", "f"]) call(name, false);
    assert.deepEqual(sent, ["a"]);
    await first;
    await Promise.resolve();
    // One at a time, an RPC that never answers would hold up the last of a
    // page's reads for a timeout each.
    assert.deepEqual(sent, ["a", "b", "c", "d", "e"]);
});

// --- The app's own read provider, against a real HTTP server ----------------

/** Every HTTP request the server got: when, the call, and calls then open. */
let requests = [];
let respond;
let server;
let defaultReadProvider;

const LATENCY_MS = 40;
const ok = (result) => ({ status: 200, body: { result } });
const TOO_MANY = { status: 429, body: null };

before(async () => {
    let open = 0;
    server = createServer((req, res) => {
        let text = "";
        req.on("data", (chunk) => (text += chunk));
        req.on("end", () => {
            const { method, params, id } = JSON.parse(text);
            open += 1;
            const request = { at: performance.now(), method, params, open };
            requests.push(request);
            // Answered, so that a provider which asks for it goes on and is
            // counted, instead of stopping at the first call.
            const { status, body } =
                method === "eth_chainId"
                    ? ok("0xcf")
                    : respond(request, requests.length);
            setTimeout(() => {
                open -= 1;
                res.writeHead(status, { "content-type": "application/json" });
                res.end(body ? JSON.stringify({ jsonrpc: "2.0", id, ...body }) : "");
            }, LATENCY_MS);
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    config.rpc = `http://127.0.0.1:${server.address().port}`;
    ({ defaultReadProvider } = await import("../src/common/provider.js"));
});

after(() => server.close());

beforeEach(() => {
    requests = [];
    _resetLogCache();
});

const contract = (name) =>
    new ethers.Contract(
        config.contractAddresses.v1[name],
        v1[name],
        defaultReadProvider
    );
const AUTHOR = "0x12BD0b15D5010De455DCe7944265Fe1D35a84023";
const authorWord = ethers.utils.hexZeroPad(AUTHOR.toLowerCase(), 32);

test("a card read and a scan draw on one limiter, and no call asks for the chain id", async () => {
    const RANGES = 14;
    const answers = {
        eth_call: authorWord,
        eth_getLogs: [],
        eth_blockNumber: ethers.utils.hexValue(100001 * RANGES),
    };
    respond = ({ method }) => ok(answers[method]);
    const scan = scanContracts(
        ["marketplace", "text", "image"].map((name) => ({
            contract: contract(name),
            fromBlock: 0,
        })),
        100001 * RANGES - 1
    );
    const card = contract("text").authorOf(1);
    assert.equal(await card, AUTHOR);
    await scan;

    const methods = requests.map((request) => request.method);
    assert.equal(methods.filter((m) => m === "eth_getLogs").length, RANGES);
    assert.equal(methods.filter((m) => m === "eth_call").length, 1);
    // The scan reads the head before it asks for the last range.
    assert.equal(methods.at(-2), "eth_blockNumber");
    assert.equal(methods.length, RANGES + 2, `also sent ${methods}`);

    assert.ok(Math.max(...requests.map((r) => r.open)) <= 4);
    // The card read is one of the calls the window counts.
    assert.ok(methods.slice(0, 12).includes("eth_call"));
    for (let i = 0; i + 12 < requests.length; i++) {
        const gap = requests[i + 12].at - requests[i].at;
        // The exact limit is tested above, on fake timers. Here requests are
        // timed on arrival, which a slow machine moves by some milliseconds.
        assert.ok(gap >= 900, `requests ${i} and ${i + 12} are ${gap} ms apart`);
    }
});

for (const [what, read, result, expected] of [
    ["a card read", () => contract("text").authorOf(1), authorWord, AUTHOR],
    ["the head block", () => readHead(defaultReadProvider), "0x10", 16],
]) {
    test(`${what}: a 429 is one HTTP request, then one paced retry`, async () => {
        respond = (request, n) => (n === 1 ? TOO_MANY : ok(result));
        assert.equal(await read(), expected);
        assert.equal(requests.length, 2);
        assert.ok(requests[1].at - requests[0].at >= 300);
    });
}

test("a call that is always throttled is sent three times, each pause double the last", async () => {
    respond = () => TOO_MANY;
    await assert.rejects(contract("text").authorOf(1), { code: "CALL_EXCEPTION" });
    assert.equal(requests.length, 3);
    const [a, b, c] = requests.map((request) => request.at);
    assert.ok(b - a >= 300 && c - b >= 600, `pauses ${b - a} and ${c - b} ms`);
});

test("a failing range in the scan is not retried a second time by the scan", async () => {
    respond = () => TOO_MANY;
    await assert.rejects(
        scanContracts([{ contract: contract("text"), fromBlock: 0 }], 10)
    );
    assert.equal(requests.length, 3);
});

test("reads that need the head block at the same time share one call for it", async () => {
    let head = 16;
    respond = () => ok(`0x${(head++).toString(16)}`);
    const heads = await Promise.all(
        Array.from({ length: 6 }, async (_, i) => {
            // Not in the same tick, where ethers would share the call itself.
            await new Promise((resolve) => setTimeout(resolve, i * 3));
            return defaultReadProvider.send("eth_blockNumber", []);
        })
    );
    assert.equal(requests.length, 1);
    assert.deepEqual(heads, Array(6).fill("0x10"));
    // Only while one is waiting: a later read gets a new head.
    assert.equal(await defaultReadProvider.send("eth_blockNumber", []), "0x11");
    assert.equal(requests.length, 2);
});

test("a node that says it timed out is asked again", async () => {
    respond = (_, n) =>
        n === 1
            ? { status: 200, body: { error: { code: -32002, message: "request timed out" } } }
            : ok(authorWord);
    assert.equal(await contract("text").authorOf(1), AUTHOR);
    assert.equal(requests.length, 2);
});

test("a call that gets no answer is given up after 15 s, not ethers' two minutes", () => {
    assert.equal(defaultReadProvider.connection.timeout, 15000);
});

test("a revert is an answer, so it is not asked for again", async () => {
    respond = () => ({
        status: 200,
        body: { error: { code: 3, message: "execution reverted" } },
    });
    await assert.rejects(contract("text").authorOf(99));
    assert.equal(requests.length, 1);
});
