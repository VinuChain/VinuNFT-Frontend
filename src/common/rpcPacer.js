import { isTransportFailure } from "./error";

/**
 * Keeps this page under the public RPC's per-IP limit.
 *
 * The RPC answers a burst with 429s that carry no `Access-Control-Allow-Origin`,
 * so the page sees a network failure and cannot even tell it was throttled. The
 * limit is about 20 requests a second, inferred from bursts: 18 a second
 * passed and 24 did not.
 *
 * A rolling window, not a token bucket: a bucket of 15 a second with a burst of
 * 4 lets 18 calls through in one second. 12 leaves room for the 4 CORS
 * preflights that can go out together when the browser's 600 s preflight cache
 * expires, so HTTP requests stay at 16 a second or fewer.
 */
export const MAX_CALLS_PER_WINDOW = 12;
export const MAX_IN_FLIGHT = 4;

/**
 * Slightly over the 1,000 ms the limit is stated in: the browser puts a request
 * on the wire a few ms after it is dispatched here, and not by the same amount
 * each time.
 */
export const WINDOW_MS = 1050;

/**
 * Returns `schedule(send)`, which runs `send` as soon as the limits allow and
 * settles as it does. Calls go out in the order they were scheduled.
 *
 * The first call goes out alone, so the browser has cached the CORS preflight
 * before several go out together. If it fails the others still go: a preflight
 * that is refused is one request, as the call behind it is never sent.
 */
export function createPacer({ now = () => performance.now() } = {}) {
    const queue = [];
    // When each of the last MAX_CALLS_PER_WINDOW calls went out, oldest first.
    const dispatched = [];
    let inFlight = 0;
    let primed = false;
    let timer = null;

    const pump = () => {
        while (queue.length > 0 && inFlight < (primed ? MAX_IN_FLIGHT : 1)) {
            if (dispatched.length === MAX_CALLS_PER_WINDOW) {
                const wait = dispatched[0] + WINDOW_MS - now();
                if (wait > 0) {
                    timer ??= setTimeout(() => {
                        timer = null;
                        pump();
                    }, Math.ceil(wait));
                    return;
                }
                dispatched.shift();
            }
            dispatched.push(now());
            inFlight += 1;
            run(queue.shift());
        }
    };

    const run = async ({ send, resolve, reject }) => {
        try {
            resolve(await send());
        } catch (error) {
            reject(error);
        } finally {
            primed = true;
            inFlight -= 1;
            pump();
        }
    };

    return (send) =>
        new Promise((resolve, reject) => {
            queue.push({ send, resolve, reject });
            pump();
        });
}

/** Attempts per call before its failure is final. */
export const MAX_ATTEMPTS = 3;
/** Before the first retry; doubles for each one after it. */
export const RETRY_BACKOFF_MS = 300;

/**
 * Run `read`, again after a pause if the RPC did not answer it. An answer the
 * caller does not like, such as a revert or a range that is too wide, would be
 * the same next time, so it is thrown at once. `abandoned` ends the retries of
 * work that has already failed elsewhere. A paced provider's calls have none:
 * the few in flight when a scan fails finish their own retries.
 */
export async function withRetry(read, abandoned = () => false) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await read();
        } catch (error) {
            if (attempt >= MAX_ATTEMPTS || !isTransportFailure(error)) {
                throw error;
            }
            await new Promise((resolve) =>
                setTimeout(resolve, RETRY_BACKOFF_MS * 2 ** (attempt - 1))
            );
            if (abandoned()) {
                throw error;
            }
        }
    }
}

const paced = new WeakSet();

/** Whether `provider` retries its own calls, so its caller must not as well. */
export const retriesItself = (provider) => paced.has(provider);

/**
 * Send every JSON-RPC call `provider` makes through one pacer, retries
 * included. A wallet's own provider is never paced: its calls go to the wallet.
 *
 * Reads that all need the head block share one call for it while it is waiting.
 * ethers shares it only within one tick, which a paced call outlives.
 */
export function paceProvider(provider, schedule = createPacer()) {
    const send = provider.send.bind(provider);
    const pacedSend = (method, params) =>
        withRetry(() => schedule(() => send(method, params)));
    let headBlock = null;
    provider.send = (method, params) => {
        if (method !== "eth_blockNumber") {
            return pacedSend(method, params);
        }
        headBlock ??= pacedSend(method, params).finally(() => {
            headBlock = null;
        });
        return headBlock;
    };
    paced.add(provider);
    return provider;
}
