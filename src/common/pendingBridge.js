/**
 * The bridge transaction that this tab still waits for, so that a reload does
 * not lose its hash. /bridge/ only shows it again, and never sends because of it.
 */
const KEY = "vinunft-pending-bridge";

/** `pending` is { hash, chainType, what }. */
export const storePendingBridge = (pending) => {
    try {
        sessionStorage.setItem(KEY, JSON.stringify(pending));
    } catch (e) {
        // Storage is full or turned off. The page still shows the hash itself.
        console.log(e);
    }
};

export const readPendingBridge = () => {
    try {
        const pending = JSON.parse(sessionStorage.getItem(KEY));
        return /^0x[0-9a-f]{64}$/i.test(pending?.hash) ? pending : null;
    } catch (e) {
        console.log(e);
        return null;
    }
};

/** Leaves the hash of any later transaction. */
export const forgetPendingBridge = (hash) => {
    if (readPendingBridge()?.hash === hash) sessionStorage.removeItem(KEY);
};
