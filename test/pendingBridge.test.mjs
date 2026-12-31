import assert from "node:assert/strict";
import test from "node:test";

const { forgetPendingBridge, readPendingBridge, storePendingBridge } = await import(
    "../src/common/pendingBridge.js"
);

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
        removeItem: (key) => items.delete(key),
    };
};

test("the result of an earlier transaction does not forget a later one", (t) => {
    useStorage(t, memory());
    assert.equal(readPendingBridge(), null);
    storePendingBridge(pending("a"));
    storePendingBridge(pending("b"));
    forgetPendingBridge(pending("a").hash);
    assert.deepEqual(readPendingBridge(), pending("b"));
    forgetPendingBridge(pending("b").hash);
    assert.equal(readPendingBridge(), null);
});

test("storage that is off or holds something else never stops the bridge", (t) => {
    const refuse = () => {
        throw new Error("denied");
    };
    useStorage(t, { getItem: refuse, setItem: refuse, removeItem: refuse });
    storePendingBridge(pending("a"));
    assert.equal(readPendingBridge(), null);
    forgetPendingBridge(pending("a").hash);

    for (const text of ["{", "null", '{"hash":"javascript:alert(1)"}']) {
        globalThis.sessionStorage = { getItem: () => text };
        assert.equal(readPendingBridge(), null);
    }
});
