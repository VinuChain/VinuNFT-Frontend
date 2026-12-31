// Only unattended reads. Wallet prompts, signatures and sends must wait for
// the visitor, however long that takes.
const READS = new Set([
    "eth_accounts",
    "eth_chainId",
    "net_version",
    "eth_call",
    "eth_blockNumber",
    "eth_getLogs",
    "eth_getBlockByNumber",
    "eth_getBlockByHash",
    "eth_getBalance",
    "eth_getCode",
    "eth_getTransactionByHash",
    "eth_getTransactionReceipt",
    "eth_getTransactionCount",
    "eth_estimateGas",
    "eth_gasPrice",
    "eth_feeHistory",
]);

const IDLE_MS = 20000;

// Wallets can queue hundreds of calls. An answer is progress for requests
// behind it, never for an older read (a later receipt poll could keep that
// read alive forever). Only the oldest pending read needs a timer.
export function withReadDeadline(provider, now = () => performance.now()) {
    const send = provider.send.bind(provider);
    let first = null;
    let last = null;
    let timer;

    function remove(read, answered) {
        if (read.done) return;
        read.done = true;
        const { previous, next } = read;
        if (next) {
            next.previous = previous;
            // The next read carries this progress forward. A timeout is
            // not an answer and must not restart anyone else's clock.
            if (answered) next.since = now();
        } else {
            last = previous;
        }
        if (previous) {
            previous.next = next;
        } else {
            first = next;
            clearTimeout(timer);
            if (first)
                arm(
                    answered
                        ? IDLE_MS
                        : Math.max(0, IDLE_MS - (now() - first.since))
                );
        }
        read.previous = read.next = null;
    }

    function arm(ms) {
        timer = setTimeout(() => {
            const read = first;
            remove(read, false);
            read.reject(
                Object.assign(new Error("Wallet read timed out."), {
                    code: "TIMEOUT",
                })
            );
        }, ms);
    }

    provider.send = (method, params) => {
        if (!READS.has(method)) return send(method, params);
        const response = send(method, params);
        return new Promise((resolve, reject) => {
            const read = { previous: last, next: null, since: now(), reject };
            if (last) last.next = read;
            else {
                first = read;
                arm(IDLE_MS);
            }
            last = read;
            const finish = (settle) => (value) => {
                remove(read, true);
                settle(value);
            };
            response.then(finish(resolve), finish(reject));
        });
    };
    return provider;
}
