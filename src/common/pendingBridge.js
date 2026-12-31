/**
 * The bridge transactions that this tab still waits for, so that a reload does
 * not lose their hashes. /bridge/ only shows them again, and never sends because
 * of them. Each is { hash, chainType, what }.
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
};

export const storePendingBridge = (pending) =>
    write([...readPendingBridges(), pending]);

/** For one that has its result, or that the user dismissed. */
export const forgetPendingBridge = (hash) => {
    write(readPendingBridges().filter((one) => one.hash !== hash));
    for (const listener of [...listeners]) listener(hash);
};

/** Calls `listener` with each forgotten hash. Answers how to stop. */
export const onForgottenBridge = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
};
