import { atom } from "recoil";

const standardErrorState = atom({
    key: "standardError",
    default: null,
});

const isTokenExistenceError = (e) => {
    // Each wallet formats errors differently, so we need a general method
    const stringified = JSON.stringify(e);
    return stringified.includes("query for nonexistent token");
};

/** The error, and every error or JSON-RPC body it was built from. */
const causesOf = (e, depth = 0) => {
    if (!e || typeof e !== "object" || depth > 5) {
        return [];
    }
    let body = null;
    try {
        body = typeof e.body === "string" ? JSON.parse(e.body) : null;
    } catch {
        // An HTML error page, not a JSON-RPC answer.
    }
    return [
        e,
        ...[e.error, e.data, e.originalError, e.cause, body].flatMap((cause) =>
            causesOf(cause, depth + 1)
        ),
    ];
};

const textsOf = (e) =>
    [e.reason, e.message].filter((text) => typeof text === "string");

const isWalletRejection = (e) =>
    causesOf(e).some(
        (cause) =>
            cause.code === 4001 ||
            cause.code === "ACTION_REJECTED" ||
            textsOf(cause).some((text) =>
                /user (rejected|denied|cancell?ed)/i.test(text)
            )
    );

/** Why a contract refused: its reason, "" if it gave none, null if none did. */
const revertReason = (e) => {
    let reason = null;
    for (const cause of causesOf(e)) {
        if (cause.code === "CALL_EXCEPTION" && cause.errorName) {
            return cause.errorName === "Error"
                ? String(cause.errorArgs?.[0] ?? cause.reason ?? "")
                : cause.errorName;
        }
        for (const text of textsOf(cause)) {
            const found =
                text.match(/reverted with reason string ['"](.*?)['"]/) ??
                text.match(/^execution reverted:?\s*(.*)$/);
            if (found) {
                reason = reason || found[1].trim();
            }
        }
    }
    return reason;
};

// ethers throws this when a wallet has moved to another chain.
const isNetworkChange = (e) =>
    e?.code === "NETWORK_ERROR" && e.event === "changed";

// What a wallet or node calls "try again": MetaMask's internal error, and
// "limit exceeded".
const RETRYABLE_RPC_CODES = [-32603, -32005];

/**
 * Whether a read failed because the RPC did not answer it, as opposed to
 * answering with an error. Only then is asking again worth anything.
 *
 * A 429 from the public RPC has no CORS header, so in a browser it is a request
 * with no response and no status, exactly like a dropped connection.
 */
const isTransportFailure = (e) => {
    if (!e || typeof e !== "object") {
        return false;
    }
    if (e.status === 429 || RETRYABLE_RPC_CODES.includes(e.code)) {
        return revertReason(e) === null;
    }
    switch (e.code) {
        case "NETWORK_ERROR":
            return !isNetworkChange(e);
        case "TIMEOUT":
            return true;
        case "SERVER_ERROR":
            // ethers uses this code for a JSON-RPC error answer too, and then
            // `error` carries the node's own numeric code.
            return typeof e.error?.code === "number"
                ? isTransportFailure(e.error)
                : true;
        case "CALL_EXCEPTION":
            // ethers reports an `eth_call` that got no answer as a revert with
            // no data. A mined transaction that failed has a receipt.
            if (e.receipt || e.transactionHash || e.errorName) {
                return false;
            }
            return e.error
                ? isTransportFailure(e.error)
                : !e.data || e.data === "0x";
        case "UNPREDICTABLE_GAS_LIMIT":
            return isTransportFailure(e.error);
        default:
            // Words decide only when there is no code: ethers quotes the node's
            // whole answer in `message`, whatever went wrong.
            return (
                typeof e.code !== "string" &&
                textsOf(e).some((text) =>
                    /requestBody|jsonrpc|code=(SERVER_ERROR|NETWORK_ERROR|TIMEOUT)|too many requests|\b(status|http|code)\W*429\b|failed to fetch/i.test(
                        text
                    )
                )
            );
    }
};

const RPC_UNAVAILABLE =
    "VinuChain's public RPC is busy or unreachable, so this did not finish. " +
    "Use Retry, or reload the page, in a minute. If you just sent a " +
    "transaction, check your wallet before sending it again.";

const isPlain = (text) =>
    typeof text === "string" &&
    text.trim() !== "" &&
    !/[{}]|https?:|requestBody|jsonrpc|\b(eth|net|wallet|personal)_\w/i.test(
        text
    );

/** One sentence a person can read. The raw error goes to the console only. */
const formatError = (e) => {
    console.error(e);
    if (isWalletRejection(e)) {
        return "You rejected the request in your wallet";
    }

    const refusal = revertReason(e);
    if (refusal !== null) {
        return isPlain(refusal)
            ? refusal
            : "The contract refused this without a readable reason.";
    }

    if (e?.message === "Internal JSON-RPC error." && isPlain(e.data?.message)) {
        return "Internal JSON-RPC error: " + e.data.message + ".";
    }

    if (causesOf(e).some(isNetworkChange)) {
        return "Your wallet is on another network. Switch it to VinuChain and try again.";
    }

    if (isTransportFailure(e) || e?.code === "SERVER_ERROR") {
        return RPC_UNAVAILABLE;
    }

    // ethers builds `message` from `reason` plus the whole request.
    return textsOf(e ?? {}).find(isPlain) ?? "Unknown error.";
};

export {
    formatError,
    isTokenExistenceError,
    isTransportFailure,
    standardErrorState,
};
