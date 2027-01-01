import { atom, DefaultValue, selector } from "recoil";
import { OTHER_ACCOUNT } from "./sendGuard";

// Recoil 0.5 can miss a repeated string when a redraw overlaps the clear.
// Record each change when it is written. The clear and the next failure can
// share a batch, so a reader may never see the empty state in between.
const errorReportState = atom({
    key: "standardErrorReport",
    default: { error: null, sequence: 0, page: null },
});

// Callers still read and compare null, a string or a lasting error. A read
// that leaves the current error alone must not announce it again.
const standardErrorState = selector({
    key: "standardError",
    get: ({ get }) => get(errorReportState).error,
    set: ({ get, set }, value) => {
        const error = value instanceof DefaultValue ? null : value;
        const current = get(errorReportState);
        if (error === current.error) return;
        set(errorReportState, {
            page: current.page,
            error,
            sequence: current.error ? current.sequence : current.sequence + 1,
        });
    },
    cachePolicy_UNSTABLE: { eviction: "most-recent" },
});

/**
 * A page error that still matters on the next page, such as a mint whose result
 * is not known. Any other one goes when the visitor leaves its page.
 */
const asLastingError = (message) => ({ message });

const isLastingError = (error) => typeof error?.message === "string";

/**
 * For `setStandardError`: a page that could not read something says so, but not
 * in place of an error that came along.
 */
const asReadError = (message) => (now) => isLastingError(now) ? now : message;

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
        if (cause.code === "CALL_EXCEPTION") {
            if (cause.errorName === "Error") {
                return String(cause.errorArgs?.[0] ?? cause.reason ?? "");
            }
            if (cause.errorName) {
                return cause.errorName === "Panic" ? "" : cause.errorName;
            }
            // Revert data that the ABI has no error for.
            if (cause.data && cause.data !== "0x") {
                reason = reason ?? "";
            }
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

const LIMIT_EXCEEDED = -32005;
const INTERNAL_ERROR = -32603;

/**
 * Wallets wrap whatever the node said in an "internal error". It means "try
 * again" only when there is nothing more specific inside.
 */
const isBareInternalError = (e) =>
    e.code === INTERNAL_ERROR &&
    causesOf(e)
        .flatMap(textsOf)
        .every((text) =>
            /^\s*(internal (json-rpc )?error\.?)?\s*$/i.test(text)
        );

/** A node that gave up on a request says so in an answer. */
const isNodeTimeout = (e) =>
    textsOf(e).some((text) =>
        /^(request timed out|execution aborted \(timeout)/i.test(text)
    );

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
    if (
        e.status === 429 ||
        e.code === LIMIT_EXCEEDED ||
        isBareInternalError(e) ||
        isNodeTimeout(e)
    ) {
        return true;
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
            // ethers reports an `eth_call` that failed as a revert with no
            // data, and puts why in `error`. Without one, the call was answered.
            return isTransportFailure(e.error);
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

const CHECK_BEFORE_RESENDING =
    "If you just sent a transaction, check your wallet before sending it again.";

const RPC_UNAVAILABLE =
    "VinuChain's public RPC is busy or unreachable, so this did not finish. " +
    "Use Retry, or reload the page, in a minute. " +
    CHECK_BEFORE_RESENDING;

const SENT_BUT_UNREAD =
    "Your transaction was sent, but its result could not be read. Do not send " +
    "it again: look for it in your wallet first.";

const WRONG_NETWORK =
    "Your wallet is on another network. Switch it to VinuChain. " +
    CHECK_BEFORE_RESENDING;

// ethers refuses to send for an account the wallet has moved away from.
const isOtherAccount = (e) =>
    e?.operation === "overrides.from" ||
    textsOf(e ?? {}).some((text) => /from address mismatch/.test(text));

const NO_USABLE_ANSWER =
    "The network gave no usable answer. If a wallet is connected, check that it " +
    "is on VinuChain, then reload the page.";

const isPlain = (text) =>
    typeof text === "string" &&
    text.trim() !== "" &&
    !/[{}]|https?:|requestBody|jsonrpc|\b(eth|net|wallet|personal)_\w/i.test(
        text
    );

/** The first text a person can read, also from JSON quoted in a message. */
const plainText = (e) =>
    causesOf(e)
        .flatMap(textsOf)
        .flatMap((text) => [text, text.match(/"message":\s*"([^"]+)"/)?.[1]])
        .find(isPlain);

/** What happened, for a person to read. The raw error goes to the console only. */
const formatError = (e) => {
    console.error(e);
    // ethers adds the hash when the wallet sent the transaction but looking it
    // up failed. A transaction that was mined and failed has a receipt too.
    if (e?.transactionHash && !e.receipt) {
        return SENT_BUT_UNREAD;
    }
    // The upload service's own words: they say nothing about the wallet or RPC.
    if (e?.code === "UPLOAD_REFUSED") {
        return isPlain(e.message)
            ? e.message
            : "The upload service refused this file. Try again later.";
    }
    if (isWalletRejection(e)) {
        return "You rejected the request in your wallet";
    }
    if (isOtherAccount(e)) {
        return OTHER_ACCOUNT;
    }
    if (e?.code === "TRANSACTION_REPLACED") {
        return e.reason === "cancelled"
            ? "Transaction cancelled from your wallet."
            : "Transaction replaced from your wallet.";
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
        return WRONG_NETWORK;
    }

    if (isTransportFailure(e) || e?.code === "SERVER_ERROR") {
        return RPC_UNAVAILABLE;
    }
    if (e?.code === "CALL_EXCEPTION" && !e.receipt) {
        return NO_USABLE_ANSWER;
    }

    // ethers builds `message` from `reason` plus the whole request.
    return plainText(e) ?? "Unknown error.";
};

export {
    asLastingError,
    asReadError,
    errorReportState,
    formatError,
    isLastingError,
    isTokenExistenceError,
    isTransportFailure,
    standardErrorState,
};
