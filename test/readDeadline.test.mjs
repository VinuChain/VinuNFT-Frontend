import { test } from "node:test";
import assert from "node:assert/strict";
const { withReadDeadline } = await import("../src/common/readDeadline.js");
const { isTransportFailure } = await import("../src/common/error.js");
const { readWithRetry } = await import("../src/common/eventScan.js");

const flush = () => new Promise((resolve) => setImmediate(resolve));
function wallet(t) {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const calls = [];
    const provider = withReadDeadline(
        {
            send(method, params) {
                return new Promise((resolve, reject) => {
                    calls.push({ method, params, resolve, reject });
                });
            },
        },
        () => Date.now()
    );
    const advance = async (ms) => {
        t.mock.timers.tick(ms);
        await flush();
    };
    return { provider, calls, advance };
}

for (const method of ["eth_call", "eth_getBlockByNumber"]) {
    test(
        "300 queued " + method + " reads can take longer than one idle window",
        async (t) => {
            const { provider, calls, advance } = wallet(t);
            const results = Promise.allSettled(
                Array.from({ length: 300 }, (_, i) =>
                    provider.send(method, [i])
                )
            );
            for (let start = 0; start < 300; start += 10) {
                await advance(1100);
                for (const call of calls.slice(start, start + 10))
                    call.resolve(call.params[0]);
                await flush();
            }
            assert.deepEqual(
                (await results).map((row) => row.value),
                Array.from({ length: 300 }, (_, i) => i)
            );
        }
    );
}

test("the last silent read expires after the wallet stops answering", async (t) => {
    const { provider, calls, advance } = wallet(t);
    let error;
    const account = provider.send("eth_accounts", []);
    const read = provider.send("eth_getBlockByNumber", []).catch((e) => {
        error = e;
    });
    await advance(15000);
    calls[0].resolve(["account"]);
    assert.deepEqual(await account, ["account"]);
    await advance(15000);
    assert.equal(error, undefined);
    await advance(6000);
    assert.ok(isTransportFailure(error));
    await read;
    const retry = provider.send("eth_call", []);
    calls[1].resolve("late");
    calls[2].resolve("current");
    assert.equal(await retry, "current");
});

test("a held send has no deadline and does not extend a read", async (t) => {
    const { provider, calls, advance } = wallet(t);
    const methods = [
        "eth_sendTransaction",
        "eth_sendRawTransaction",
        "eth_sign",
        "personal_sign",
        "eth_signTypedData_v4",
        "eth_requestAccounts",
        "wallet_switchEthereumChain",
        "wallet_requestPermissions",
        "other_method",
    ];
    const prompts = Promise.allSettled(
        methods.map((method) => provider.send(method, []))
    );
    await advance(25000);
    let failure;
    provider.send("eth_call", []).catch((error) => {
        failure = error;
    });
    await advance(10000);
    calls[1].resolve("hash");
    await advance(11000);
    assert.equal(failure?.code, "TIMEOUT");
    await advance(60000);
    for (const call of calls.slice(0, methods.length)) call.resolve("hash");
    assert.deepEqual(
        await prompts,
        methods.map(() => ({ status: "fulfilled", value: "hash" }))
    );
});

test("a silent log read expires on each of the scan's three attempts", async (t) => {
    const { provider, calls, advance } = wallet(t);
    let failure;
    const result = readWithRetry(provider, () =>
        provider.send("eth_getLogs", [])
    ).catch((error) => {
        failure = error;
    });
    for (const delay of [300, 600, 0]) {
        assert.equal(failure, undefined);
        await advance(20000);
        await advance(delay);
    }
    assert.equal(calls.length, 3);
    assert.ok(isTransportFailure(failure));
    await result;
});

test("a rejected read passes its original error through and resets silence", async (t) => {
    const { provider, calls, advance } = wallet(t);
    const error = new Error("unavailable");
    const first = provider.send("eth_accounts", []);
    const second = Promise.allSettled([provider.send("eth_chainId", [])]);
    await advance(14000);
    calls[0].reject(error);
    await assert.rejects(first, (reason) => reason === error);
    await advance(14000);
    calls[1].resolve("0xcf");
    assert.deepEqual(await second, [{ status: "fulfilled", value: "0xcf" }]);
});

test("later block and receipt polls cannot keep a silent read pending", async (t) => {
    const { provider, calls, advance } = wallet(t);
    let error;
    provider.send("eth_call", []).catch((e) => {
        error = e;
    });
    for (let i = 0; i < 6; i++) {
        await advance(4000);
        for (const method of ["eth_blockNumber", "eth_getTransactionReceipt"]) {
            const poll = provider.send(method, []);
            calls.at(-1).resolve(null);
            await poll;
        }
    }
    assert.equal(error?.code, "TIMEOUT");
});

test("an earlier timeout does not shorten a later read's own window", async (t) => {
    const { provider, calls, advance } = wallet(t);
    const silent = provider.send("eth_call", []).catch((error) => error.code);
    await advance(15000);
    const later = Promise.allSettled([provider.send("eth_getLogs", [])]);
    await advance(10000);
    assert.equal(await silent, "TIMEOUT");
    calls[1].resolve([]);
    assert.deepEqual(await later, [{ status: "fulfilled", value: [] }]);
});
