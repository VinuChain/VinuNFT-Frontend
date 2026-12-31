/**
 * The bridge transactions that this tab still waits for, so that a reload does
 * not lose their hashes. /bridge/ only shows them again, and never sends because
 * of them. Each is { hash, chainType, what, result }, with a `result` ("confirmed"
 * or "failed") once a run that the user has left has one.
 */
const KEY = "vinunft-pending-bridge";
const listeners = new Set();

export const readPendingBridges = () => {
    try {
        const pending = JSON.parse(sessionStorage.getItem(KEY));
        return Array.isArray(pending)
            ? pending.filter((one) => /^0x[0-9a-f]{64}$/i.test(one?.hash))
            : [];
    } catch (e) {
        console.log(e);
        return [];
    }
};

const write = (pending) => {
    try {
        sessionStorage.setItem(KEY, JSON.stringify(pending));
    } catch (e) {
        // Storage is full or turned off. The page still shows the hash itself.
        console.log(e);
    }
    for (const listener of [...listeners]) listener();
};

export const storePendingBridge = (pending) =>
    write([...readPendingBridges(), pending]);

export const forgetPendingBridge = (hash) =>
    write(readPendingBridges().filter((one) => one.hash !== hash));

/** Calls `listener` after each change. Answers how to stop. */
export const onPendingBridges = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
};
