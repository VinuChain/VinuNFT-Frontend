import assert from "node:assert/strict";
import test from "node:test";

const { forgetPendingBridge, onPendingBridges, readPendingBridges, storePendingBridge } =
    await import("../src/common/pendingBridge.js");

const pending = (digit) => ({
    hash: `0x${digit.repeat(64)}`,
    chainType: "BNB",
    what: "approval",
});
const useStorage = (t, storage) => {
    globalThis.sessionStorage = storage;
    t.after(() => delete globalThis.sessionStorage);
};
const memory = () => {
    const items = new Map();
    return {
        getItem: (key) => items.get(key) ?? null,
        setItem: (key, value) => items.set(key, value),
    };
};

test("each transaction is kept until its own result, whatever is sent after it", (t) => {
    useStorage(t, memory());
    const seen = [];
    const stop = onPendingBridges(() => seen.push(readPendingBridges().length));
    const [a, b] = [pending("a"), pending("b")];
    assert.deepEqual(readPendingBridges(), []);
    storePendingBridge(a);
    storePendingBridge(b);
    assert.deepEqual(readPendingBridges(), [a, b]);
    forgetPendingBridge(b.hash);
    assert.deepEqual(readPendingBridges(), [a]);
    stop();
    forgetPendingBridge(a.hash);
    assert.deepEqual(readPendingBridges(), []);
    assert.deepEqual(seen, [1, 2, 1]);
});

test("storage that is off or holds something else never stops the bridge", (t) => {
    const refuse = () => {
        throw new Error("denied");
    };
    useStorage(t, { getItem: refuse, setItem: refuse });
    storePendingBridge(pending("a"));
    forgetPendingBridge(pending("a").hash);
    assert.deepEqual(readPendingBridges(), []);

    for (const text of ["{", "null", '{"hash":1}', '[null,{"hash":"javascript:alert(1)"}]']) {
        globalThis.sessionStorage = { getItem: () => text };
        assert.deepEqual(readPendingBridges(), []);
    }
});
