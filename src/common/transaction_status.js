import { useEffect } from "react";
import { ethers } from "ethers";
import { atom, useRecoilState } from "recoil";
import { v1 } from "./abi";
import config from "../config";
import { formatError } from "./error";
import { readHead } from "./eventScan";
import { currentWalletProvider, defaultReadProvider } from "./provider";
import { requireVinuChain } from "./sendGuard";

/** The deployed contracts, by the address a receipt log carries. */
const INTERFACES = Object.fromEntries(
    Object.entries(config.contractAddresses.v1).map(([name, address]) => [
        address.toLowerCase(),
        new ethers.utils.Interface(v1[name]),
    ])
);

/**
 * A provider receipt, given the `events` array `tx.wait()` would have attached.
 *
 * A receipt fetched from the node carries raw logs; only a receipt that came
 * back through a contract's `wait()` has them parsed. Callers — the mint flow
 * above all — read `receipt.events` to learn WHICH token was minted, so a
 * receipt without them reports a success it cannot describe. Decoding here, at
 * the one seam that produces a raw receipt, keeps a single decoding path.
 *
 * Unparseable logs are kept as they arrived, exactly as ethers does: a log from
 * another contract is not ours to describe, and dropping it would make the
 * receipt lie about what the transaction did.
 */
const withParsedEvents = (receipt) => {
    if (!receipt || receipt.events) {
        return receipt;
    }
    const events = (receipt.logs ?? []).map((log) => {
        const iface = INTERFACES[String(log.address).toLowerCase()];
        if (!iface) {
            return log;
        }
        try {
            const parsed = iface.parseLog(log);
            return {
                ...log,
                event: parsed.name,
                eventSignature: parsed.signature,
                args: parsed.args,
            };
        } catch (e) {
            return log;
        }
    });
    return { ...receipt, events };
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const logger = new ethers.utils.Logger("transaction_status");
const formatter = new ethers.providers.Formatter();

/** The receipt as ethers formats it, or null while there is none. */
const readReceipt = async (hash, provider) => {
    const receipt = await provider.send("eth_getTransactionReceipt", [hash]);
    // Some nodes give a receipt before its block is final, without a hash.
    return receipt?.blockHash ? formatter.receipt(receipt) : null;
};

/** How long `waitForResult` leaves a transaction to ethers between its own checks. */
const RESULT_CHECK_MS = 10 * 1000;
// How far before the wait a replacement may have been mined, in seconds.
const REPLACEMENT_MARGIN_S = 60;
// Blocks this close to the head may still change, or be new to a node that lags.
const UNSETTLED_BLOCKS = 16;

/** Why ethers would say that `mined` took the place of `transaction`. */
const replacementReason = (transaction, mined) => {
    if (
        mined.data === transaction.data &&
        mined.to === transaction.to &&
        mined.value.eq(transaction.value)
    ) {
        return "repriced";
    }
    return mined.data === "0x" &&
        mined.from === mined.to &&
        mined.value.isZero()
        ? "cancelled"
        : "replaced";
};

/**
 * The transaction that was mined with this one's nonce, or null. The newest blocks
 * come first, because it has only just been mined when the nonce shows it. `seen`
 * holds the blocks that don't have it and are too old to change.
 *
 * It goes back `waitedMs`, to when the wait began, and a little further. That is counted
 * from the newest block's own time, so a computer with a wrong clock looks as far.
 */
const findReplacement = async (
    transaction,
    provider,
    waitedMs,
    seen,
    watch
) => {
    const { from, nonce, hash } = transaction;
    const count = await provider.send("eth_getTransactionCount", [
        from.toLowerCase(),
        "latest",
    ]);
    if (Number(count) <= nonce) {
        return null;
    }
    const head = await readHead(provider);
    const seconds = waitedMs / 1000 + REPLACEMENT_MARGIN_S;
    let oldest = null;
    for (let number = head; number >= 0 && !watch.done; number -= 1) {
        if (seen.has(number)) {
            continue;
        }
        const block = await provider.send("eth_getBlockByNumber", [
            ethers.utils.hexValue(number),
            true,
        ]);
        // Throws if the wallet has been switched to another network. Its blocks say
        // nothing about this transaction, and must not count as seen.
        await provider.getNetwork();
        if (!block) {
            // The node that answers may not have the newest blocks yet.
            if (number > head - UNSETTLED_BLOCKS) {
                continue;
            }
            return null;
        }
        oldest ??= Number(block.timestamp) - seconds;
        const mined = block.transactions.find(
            (other) =>
                other.from.toLowerCase() === from.toLowerCase() &&
                Number(other.nonce) === nonce
        );
        if (mined) {
            // The transaction itself, if it was mined since its receipt was read.
            return mined.hash === hash
                ? null
                : formatter.transactionResponse(mined);
        }
        if (Number(block.timestamp) < oldest) {
            return null;
        }
        if (number <= head - UNSETTLED_BLOCKS) {
            seen.add(number);
        }
    }
    return null;
};

/** The receipt, or the error `wait` ends with, once the chain has either. */
const watchResult = async (transaction, provider, everyMs, watch) => {
    const { hash } = transaction;
    let checkedAt = Date.now();
    let waitedMs = 0;
    const seen = new Set();

    const look = async () => {
        const receipt = await readReceipt(hash, provider);
        if (receipt?.status === 0) {
            return {
                error: logger.makeError(
                    "transaction failed",
                    ethers.errors.CALL_EXCEPTION,
                    { transactionHash: hash, transaction, receipt }
                ),
            };
        }
        if (receipt) {
            return { receipt: withParsedEvents(receipt) };
        }
        const mined = await findReplacement(
            transaction,
            provider,
            waitedMs,
            seen,
            watch
        );
        const minedReceipt = mined && (await readReceipt(mined.hash, provider));
        if (!minedReceipt) {
            return null;
        }
        const reason = replacementReason(transaction, mined);
        return {
            error: logger.makeError(
                "transaction was replaced",
                ethers.errors.TRANSACTION_REPLACED,
                {
                    cancelled: reason !== "repriced",
                    reason,
                    replacement: mined,
                    hash,
                    receipt: minedReceipt,
                }
            ),
        };
    };

    while (!watch.done) {
        await sleep(everyMs);
        if (watch.done) {
            break;
        }
        // At least the sleep, in case the computer's clock was set back.
        const now = Date.now();
        waitedMs += Math.max(everyMs, now - checkedAt);
        checkedAt = now;
        // No answer says nothing about the transaction, so it is asked for again.
        const result = await look().catch((e) => console.log(e));
        if (result?.error) {
            throw result.error;
        }
        if (result) {
            return result.receipt;
        }
    }
};

/**
 * `transaction.wait(1)`, which also ends if the RPC once gave a head that was far
 * too high. ethers looks for the receipt, and for a replacement, only when its block
 * number changes, and that never goes down: after such a head it would wait until the
 * chain gets there. So every `everyMs` this asks `provider`, on the transaction's
 * chain, itself. Whichever knows first decides, and both end the same way.
 */
const waitForResult = async (
    transaction,
    provider,
    everyMs = RESULT_CHECK_MS
) => {
    const watch = { done: false };
    try {
        return await Promise.race([
            transaction.wait(1),
            watchResult(transaction, provider, everyMs, watch),
        ]);
    } finally {
        watch.done = true;
    }
};

const LOOKUP_MS = 2 * 1000;

/** The transaction with this hash, asked for until the RPC gives it. */
const findSent = async (hash, provider) => {
    for (;;) {
        const transaction = await provider
            .getTransaction(hash)
            .catch((e) => console.log(e));
        if (transaction) {
            return transaction;
        }
        await sleep(LOOKUP_MS);
    }
};

/**
 * Waits for the transaction whose hash `sending` gives, and answers the hash it was
 * mined under, which is another one if the wallet sped it up. Throws if it was not
 * sent or did not succeed. `onSent` gets the hash as soon as the wallet gives it.
 *
 * `sending` is ethers' `sendUncheckedTransaction`. Its `sendTransaction` keeps the hash
 * back until the RPC knows the transaction, and its `wait` ends if the first read gets
 * no answer. Neither says anything about the transaction, so this goes on.
 */
const waitForSuccess = async (sending, provider, onSent = () => {}) => {
    const sent = await sending;
    onSent(sent);
    const transaction = await findSent(sent, provider);
    try {
        await waitForResult(transaction, provider).catch((e) => {
            if (
                classifyTransactionError(e, transaction).status !== "approved"
            ) {
                throw e;
            }
            console.log(e);
            return watchResult(transaction, provider, RESULT_CHECK_MS, {
                done: false,
            });
        });
        return transaction.hash;
    } catch (e) {
        const { status, hash } = classifyTransactionError(e, transaction);
        if (status === "success") {
            return hash;
        }
        throw e;
    }
};

const transactionListenersState = atom({
    key: "transactionListeners",
    default: [],
});

// Transaction status schema:
/*
{
    status: 'pending' | 'approved' | 'success' | 'error',
    name: string,
    content [optional]: any,
    url [optional]: string,
    hash: string,
    errorMessage [only if status == 'error']: string
    unread [only if status == 'approved']: true once its result could not be read
    stale [only if status == 'success']: true if the page still shows what was
        there before the transaction
}
*/
// Pending = not approved yet
// Approved = Approved, not inserted yet

const TRANSACTION_STORAGE_KEY = "vinunft.transactions";
// A day is long enough to cover a reload mid-transaction and short enough that
// the key cannot grow without bound over a browser's lifetime.
const TRANSACTION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const pruneTransactions = (stored, now) =>
    Object.fromEntries(
        Object.entries(stored ?? {}).filter(
            ([, entry]) =>
                entry &&
                typeof entry.updatedAt === "number" &&
                now - entry.updatedAt < TRANSACTION_MAX_AGE_MS
        )
    );

const REVERTED_ON_CHAIN = "Transaction reverted on chain.";

/**
 * What a stored entry becomes once the chain has been asked about it.
 * `null` means "no news" — an absent receipt is a transaction still in the
 * mempool, which must stay pending rather than be reported as failed.
 */
const statusFromReceipt = (entry, receipt) => {
    if (!receipt) {
        return null;
    }
    if (receipt.status === 0) {
        return {
            ...entry,
            status: "error",
            errorMessage: REVERTED_ON_CHAIN,
        };
    }
    return { ...entry, status: "success" };
};

const readStoredTransactions = () => {
    if (typeof window === "undefined" || !window.localStorage) {
        return {};
    }
    try {
        return pruneTransactions(
            JSON.parse(window.localStorage.getItem(TRANSACTION_STORAGE_KEY)),
            Date.now()
        );
    } catch {
        return {};
    }
};

/**
 * Pure: what the store holds after one status change.
 *
 * Only UNRESOLVED transactions are kept. Restoration replays every stored entry
 * into a toast, so keeping a finished one raised its "Transaction mined" toast
 * again on every reload for the next 24 hours, as though it had just happened —
 * and there is nothing left to re-resolve either way.
 */
const nextStoredTransactions = (stored, transactionId, status, now) => {
    const next = { ...stored };
    if (status.status === "success" || status.status === "error") {
        delete next[transactionId];
        return next;
    }
    const previous = stored[transactionId];
    next[transactionId] = {
        id: Number(transactionId),
        name: status.name,
        status: status.status,
        hash: status.hash,
        errorMessage: status.errorMessage,
        unread: status.unread,
        // Age is measured from the last real change, not from the last
        // write. Restoring rewrites every entry, so a `now` here
        // would keep a transaction that never mines alive forever.
        updatedAt:
            previous && previous.status === status.status
                ? previous.updatedAt
                : now,
    };
    return next;
};

const writeStoredTransaction = (transactionId, status) => {
    // Only a transaction that reached the chain is worth restoring: without a
    // hash there is nothing to re-resolve, and the wallet prompt it was
    // waiting on died with the page.
    if (typeof window === "undefined" || !window.localStorage || !status.hash) {
        return;
    }
    try {
        window.localStorage.setItem(
            TRANSACTION_STORAGE_KEY,
            JSON.stringify(
                nextStoredTransactions(
                    readStoredTransactions(),
                    transactionId,
                    status,
                    Date.now()
                )
            )
        );
    } catch {
        // A full or blocked localStorage must not break the transaction the
        // user is actually running.
    }
};

/**
 * Re-resolve the transactions a reload interrupted, all at once.
 *
 * `tx.wait()` died with the page, so nothing else is watching these. A single
 * `getTransactionReceipt` is not enough: a transaction still in the mempool has
 * no receipt yet, and the recovery used to end there and leave the notification
 * "approved" forever even after it mined. So this keeps asking, and not with
 * ethers' `waitForTransaction`: see `waitForResult`.
 *
 * In parallel, because one transaction that never mines would otherwise starve
 * every entry behind it, and bounded, because a dropped transaction would poll
 * for the life of the tab. On timeout the entry stays pending — an outcome we
 * do not know is not an outcome — and the next reload picks it up again, since
 * only unresolved transactions are stored.
 */
const RESTORE_WATCH_MS = 10 * 60 * 1000;
const RESTORE_CHECK_MS = 4 * 1000;

/** The receipt, asked for until there is one, or null once the time is up. */
const watchReceipt = async (hash, provider, everyMs) => {
    const deadline = Date.now() + RESTORE_WATCH_MS;
    while (Date.now() < deadline) {
        const receipt = await readReceipt(hash, provider).catch((e) =>
            console.log(e)
        );
        if (receipt) {
            return receipt;
        }
        await sleep(everyMs);
    }
    return null;
};

const restoreUnresolved = (
    entries,
    provider,
    update,
    everyMs = RESTORE_CHECK_MS
) =>
    Promise.all(
        entries
            .filter(
                (entry) =>
                    entry.status === "pending" || entry.status === "approved"
            )
            .map(async (entry) => {
                const resolved = statusFromReceipt(
                    entry,
                    await watchReceipt(entry.hash, provider, everyMs)
                );
                if (resolved) {
                    update(entry.id, resolved);
                }
            })
    );

// Restoring is once per page, not once per component: every component that
// calls this hook would otherwise replay the same toasts.
let restoredFromStorage = false;

const useTransactionStatus = () => {
    const [transactionListeners, setTransactionListeners] = useRecoilState(
        transactionListenersState
    );

    const register = (listener) => {
        setTransactionListeners((transactionListeners) => {
            if (transactionListeners.includes(listener)) {
                return transactionListeners;
            }
            return [...transactionListeners, listener];
        });
    };

    const updateTransactionStatus = async (transactionId, status) => {
        writeStoredTransaction(transactionId, status);

        for (const listener of transactionListeners) {
            listener(transactionId, status);
        }
    };

    // Waits for a listener, because a replay into an empty listener list is
    // silently lost and the reloaded page shows nothing.
    useEffect(() => {
        if (restoredFromStorage || transactionListeners.length === 0) {
            return;
        }
        restoredFromStorage = true;

        const stored = readStoredTransactions();
        const entries = Object.values(stored);
        if (entries.length === 0) {
            return;
        }

        // New transactions must not reuse a restored id: the id is also the
        // toast id, so a collision overwrites the restored notification.
        nextTransactionId = Math.max(
            nextTransactionId,
            ...entries.map((entry) => entry.id + 1)
        );

        for (const entry of entries) {
            updateTransactionStatus(entry.id, entry);
        }

        restoreUnresolved(
            entries,
            defaultReadProvider,
            updateTransactionStatus
        );
    }, [transactionListeners]);

    return {
        updateTransactionStatus,
        register,
    };
};

/**
 * ethers throws TRANSACTION_REPLACED out of tx.wait() whenever the wallet
 * speeds up, cancels or replaces a pending transaction. A speed-up ("repriced")
 * carries out the same intent and mines, so reporting it as a failure invites
 * the user to pay for the same NFT twice. Kept pure so the branches are
 * testable without block-replacement machinery.
 */
const classifyTransactionError = (e, transaction) => {
    if (e?.code === "TRANSACTION_REPLACED") {
        const hash = e.replacement?.hash;
        // The replacement is the transaction that MINED. The mint's content
        // function renders its own explorer link from `transaction.hash`, so
        // describing the superseded original sends the user to a hash the
        // chain does not have.
        const replacement = hash ? { ...transaction, hash } : transaction;
        // Mined is not the same as successful: ethers does not check the
        // replacement's receipt, as it does the original's.
        if (e.reason === "repriced" && e.receipt?.status === 0) {
            return {
                status: "error",
                hash,
                transaction: replacement,
                errorMessage: REVERTED_ON_CHAIN,
            };
        }
        if (e.reason === "repriced") {
            // This receipt comes straight from the provider, not from a
            // contract's wait(), so its logs are raw — and the mint's content
            // function reads the parsed `events` array unguarded.
            return {
                status: "success",
                hash,
                transaction: replacement,
                receipt: withParsedEvents(e.receipt) ?? { events: [] },
            };
        }
        return {
            status: "error",
            hash,
            transaction: replacement,
            errorMessage:
                e.reason === "cancelled"
                    ? "Transaction cancelled from your wallet."
                    : "Transaction replaced from your wallet.",
        };
    }

    // It was sent, and nothing says how it ended: the RPC did not answer. A
    // transaction that was mined and reverted carries its receipt.
    const hash = transaction?.hash ?? e?.transactionHash;
    if (hash && !e?.receipt) {
        return { status: "approved", unread: true, hash, transaction };
    }

    return { status: "error", transaction, errorMessage: formatError(e) };
};

let nextTransactionId = 0;

const useTransactionHelper = () => {
    const { updateTransactionStatus } = useTransactionStatus();
    const newId = () => nextTransactionId++;

    const handleTransaction = async (
        transactionFunction,
        transactionName,
        contentFunction
    ) => {
        const transactionId = newId();
        let transaction;
        try {
            updateTransactionStatus(transactionId, {
                status: "pending",
                name: transactionName,
                content: contentFunction
                    ? await contentFunction("pending")
                    : null,
            });
            // The provider checks again right before it asks the wallet. This one
            // comes before the gas estimate, which fails on another network or
            // account for reasons that mislead.
            const wallet = currentWalletProvider();
            if (wallet) {
                await requireVinuChain(wallet);
            }
            transaction = await transactionFunction();
            updateTransactionStatus(transactionId, {
                status: "approved",
                name: transactionName,
                hash: transaction.hash,
                content: contentFunction
                    ? await contentFunction("approved", transaction)
                    : null,
            });

            const receipt = await waitForResult(
                transaction,
                defaultReadProvider
            );

            updateTransactionStatus(transactionId, {
                status: "success",
                name: transactionName,
                hash: transaction.hash,
                content: contentFunction
                    ? await contentFunction(
                          "success",
                          transaction,
                          true,
                          receipt
                      )
                    : null,
            });

            return {
                transaction,
                receipt,
                success: true,
            };
        } catch (e) {
            // `mined` is the original unless the wallet replaced it, in which
            // case it is the transaction that actually reached the chain.
            const {
                status,
                hash,
                errorMessage,
                receipt,
                transaction: mined,
            } = classifyTransactionError(e, transaction);

            if (status === "success") {
                updateTransactionStatus(transactionId, {
                    status: "success",
                    name: transactionName,
                    hash,
                    content: contentFunction
                        ? await contentFunction("success", mined, true, receipt)
                        : null,
                });
                return { transaction: mined, receipt, success: true };
            }

            console.log(e);
            if (status === "approved") {
                // As ethers does when its own lookup fails after sending, so
                // that formatError never tells a caller to send it again.
                if (Object.isExtensible(e)) {
                    e.transactionHash = hash;
                }
                const entry = {
                    id: transactionId,
                    name: transactionName,
                    status,
                    unread: true,
                    hash,
                };
                updateTransactionStatus(transactionId, entry);
                restoreUnresolved(
                    [entry],
                    defaultReadProvider,
                    // Nothing on this page refreshes itself for it. A mint, the
                    // one caller with a contentFunction, shows nothing to refresh.
                    (id, resolved) =>
                        updateTransactionStatus(id, {
                            ...resolved,
                            stale: !contentFunction,
                        })
                );
                return { error: e, success: false };
            }

            updateTransactionStatus(transactionId, {
                status: "error",
                name: transactionName,
                hash: hash ?? transaction?.hash,
                errorMessage,
                content: contentFunction
                    ? await contentFunction("success", mined, false)
                    : null,
            });

            return {
                error: e,
                success: false,
            };
        }
    };
    return handleTransaction;
};

export {
    useTransactionStatus,
    nextStoredTransactions,
    restoreUnresolved,
    RESTORE_WATCH_MS,
    useTransactionHelper,
    waitForResult,
    waitForSuccess,
    classifyTransactionError,
    pruneTransactions,
    statusFromReceipt,
    TRANSACTION_MAX_AGE_MS,
};
