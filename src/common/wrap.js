import { ethers } from "ethers";
import { atom } from "recoil";
import config from "../config";
import { readHead } from "./eventScan";
import { parseTokenAmount } from "./utils";

/**
 * Paying for a purchase in VC.
 *
 * The v1 marketplace is paid in WVC, by allowance. Its `buyToken` is payable
 * but cannot pay native VC back out, so VC sent to it would be stuck. A buyer
 * who holds VC therefore wraps it first, and WVC's `deposit()` is the only call
 * in a purchase that may carry native value. `depositRequest` is the one place
 * that builds it.
 *
 * Every amount here is a BigNumber in base units.
 */

// deposit(), present in the bytecode at config.tokens.wvc.address.
const DEPOSIT_DATA = "0xd0e30db0";

const FUNDS_ABI = [
    "function balanceOf(address) view returns (uint256)",
    "function allowance(address,address) view returns (uint256)",
];
const approveInterface = new ethers.utils.Interface([
    "function approve(address,uint256)",
]);

// Kept back for the purchase, whose gas can't be estimated until the approval
// has mined. Purchases on chain 207 have used about 125,000.
const BUY_GAS = 200000;

const zero = ethers.constants.Zero;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** What `amount` items at `price` cost, or null while either is unusable. */
export function purchaseTotal(price, amount, tokenId) {
    if (!/^\d+$/.test(String(amount ?? ""))) return null;
    try {
        const total = parseTokenAmount(String(price), tokenId).mul(
            String(amount)
        );
        return total.gt(0) ? total : null;
    } catch {
        return null;
    }
}

/** How much of `total` the balance does not cover. */
export const shortfall = (total, balance) =>
    balance.lt(total) ? total.sub(balance) : zero;

export const depositRequest = (amount) => ({
    to: config.tokens.wvc.address,
    data: DEPOSIT_DATA,
    value: amount,
});

/** Reject instead of waiting forever on a node that never answers. */
export function withTimeout(promise, ms = 20000) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(
                () => reject(new Error("VinuChain took too long to answer.")),
                ms
            );
        }),
    ]).finally(() => clearTimeout(timer));
}

/**
 * The buyer's payment-token balance, marketplace allowance and VC balance.
 *
 * After a wrap or an approval mines, `minBlock` is its block. The wallet's node
 * can be ahead of the one read here, and a balance from before the wrap would
 * ask the buyer to wrap a second time, so the read is pinned to a block at or
 * past it. A node that does not have that block yet answers "header not found",
 * which is why the pinned read is retried.
 */
export async function readFunds(
    provider,
    owner,
    tokenId,
    { minBlock = 0, attempts = 10, delayMs = 1000 } = {}
) {
    const token = new ethers.Contract(
        config.tokens[tokenId].address,
        FUNDS_ABI,
        provider
    );
    const readAt = async (blockTag) => {
        const [balance, allowance, native] = await Promise.all([
            token.balanceOf(owner, { blockTag }),
            token.allowance(owner, config.contractAddresses.v1.marketplace, {
                blockTag,
            }),
            provider.getBalance(owner, blockTag),
        ]);
        return { owner, balance, allowance, native };
    };

    if (!minBlock) return readAt("latest");

    let failure;
    for (let attempt = 0; attempt < attempts; attempt++) {
        if (attempt > 0) await sleep(delayMs);
        try {
            // Not `getBlockNumber()`: ethers never lets that go down, so one head
            // that was too high would fail every attempt.
            const head = await readHead(provider);
            if (head >= minBlock) return await readAt(head);
            failure = new Error(`Block ${minBlock} is not available yet.`);
        } catch (e) {
            failure = e;
        }
    }
    throw failure;
}

/**
 * The network fees between a buyer short of WVC and the NFT: `wrap` for the
 * wrap itself, `later` for the approval (unless `approved`) and the purchase.
 * null if the node won't quote them, which is not a fee of zero.
 */
export async function quoteFees(provider, owner, { amount, total, approved }) {
    try {
        const [gasPrice, wrapGas, approveGas] = await Promise.all([
            provider.getGasPrice(),
            provider.estimateGas({ from: owner, ...depositRequest(amount) }),
            approved
                ? zero
                : provider.estimateGas({
                      from: owner,
                      to: config.tokens.wvc.address,
                      data: approveInterface.encodeFunctionData("approve", [
                          config.contractAddresses.v1.marketplace,
                          total,
                      ]),
                  }),
        ]);
        return {
            wrap: wrapGas.mul(gasPrice),
            later: approveGas.add(BUY_GAS).mul(gasPrice),
        };
    } catch {
        return null;
    }
}

const NO_ANSWER = "Your wallet or VinuChain didn't answer. Try again.";

/** An error raised before the wallet was asked to send anything. */
export const notSent = (message) =>
    Object.assign(new Error(message), { code: "NOT_SENT" });

/**
 * Refuse to sign on another network, where these addresses are not ours: VC's
 * place there is taken by another coin, and a deposit would be lost. Asked of
 * the wallet each time, because it can switch without telling the page.
 */
export async function requireVinuChain(walletProvider) {
    const chainId = await walletProvider.send("eth_chainId", []);
    if (Number(chainId) !== config.networks.main.chainId) {
        throw notSent(
            "Your wallet is on another network. Switch it to VinuChain and try again."
        );
    }
}

/**
 * How many transactions the account has sent. Refuses while one of them still
 * waits to be mined: it may be a wrap that the balance does not show yet, sent
 * before a reload, and a second one would wrap the same amount twice.
 *
 * Best effort, not a guarantee: a node that does not count pending
 * transactions answers the same number for both, and nothing is refused.
 */
export async function requireNothingPending(walletProvider, owner) {
    const [mined, sent] = await Promise.all([
        walletProvider.getTransactionCount(owner, "latest"),
        walletProvider.getTransactionCount(owner, "pending"),
    ]);
    if (sent > mined) {
        throw notSent(
            "Your account has a transaction still waiting on VinuChain. Try again once it finishes."
        );
    }
    return sent;
}

/**
 * What the wallet's node knows before a wrap, asked in this order: with nothing
 * pending, every wrap it has seen is mined by `minBlock`. A balance read at that
 * block or later therefore shows them all, even if another node is behind.
 */
export async function checkBeforeWrap(walletProvider, owner) {
    await requireVinuChain(walletProvider);
    const sentBefore = await requireNothingPending(walletProvider, owner);
    const minBlock = Number(await walletProvider.send("eth_blockNumber", []));
    return { sentBefore, minBlock };
}

/**
 * Run `send` with a provider of its own on the buyer's wallet, to learn what
 * ethers does not say: `onAsk` when the wallet is asked to send, and `onHash`
 * as soon as it answers. ethers only hands over the transaction once the node
 * can find it, which for a dropped one is never.
 *
 * A wallet that hangs on a check is given up after `ms`, and is then never
 * asked to send. Once it has been asked, the buyer may still be deciding.
 */
export function sendThroughWallet(
    walletProvider,
    send,
    { onAsk, onHash },
    ms = 20000
) {
    const provider = new ethers.providers.Web3Provider(walletProvider.provider);
    provider.pollingInterval = walletProvider.pollingInterval;
    const request = provider.send.bind(provider);
    let gaveUp = false;
    let timer;
    provider.send = async (method, params) => {
        if (method !== "eth_sendTransaction") return request(method, params);
        if (gaveUp) throw notSent(NO_ANSWER);
        clearTimeout(timer);
        onAsk();
        const hash = await request(method, params);
        onHash(hash);
        return hash;
    };
    return new Promise((resolve, reject) => {
        timer = setTimeout(() => {
            gaveUp = true;
            reject(notSent(NO_ANSWER));
        }, ms);
        send(provider)
            .finally(() => clearTimeout(timer))
            .then(resolve, reject);
    });
}

/**
 * Wrap exactly `amount` of `owner`'s VC into WVC, unless the account has sent
 * anything since `sentBefore` was counted. Naming the owner makes ethers refuse
 * if the wallet has moved to another account.
 */
export const sendDeposit = (
    walletProvider,
    owner,
    amount,
    sentBefore,
    reports,
    ms
) =>
    sendThroughWallet(
        walletProvider,
        async (provider) => {
            await requireVinuChain(provider);
            if ((await requireNothingPending(provider, owner)) !== sentBefore) {
                throw notSent(
                    "Your account sent another transaction in the meantime. Try again."
                );
            }
            return provider.getSigner().sendTransaction({
                ...depositRequest(amount),
                from: owner,
                chainId: config.networks.main.chainId,
            });
        },
        reports,
        ms
    );

/** Let the marketplace spend exactly `total` of `owner`'s payment token. */
export const sendApproval = (
    walletProvider,
    owner,
    tokenId,
    total,
    reports,
    ms
) =>
    sendThroughWallet(
        walletProvider,
        async (provider) => {
            await requireVinuChain(provider);
            return new ethers.Contract(
                config.tokens[tokenId].address,
                approveInterface,
                provider.getSigner()
            ).approve(config.contractAddresses.v1.marketplace, total, {
                from: owner,
            });
        },
        reports,
        ms
    );

/**
 * The wraps and approvals of each account, by lowercase address.
 *
 * Shared by every buy dialog and kept when one unmounts, because each listing
 * has its own dialog and an account switch or a Retry remounts them all. A
 * dialog that forgot an unresolved wrap, or the block the last one mined in,
 * could ask for the same wrap again.
 *
 * - `activity`: the step under way, or how the last one ended, as
 *   { run: { step, amount, owner, label }, phase, message?, hash?, slow? }.
 * - `lastWrap`: the run of the last wrap that mined.
 * - `minBlock`: the block of the last step that mined; no read may be older.
 * - `ended`: how many steps have ended, so a dialog knows its read is old.
 */
export const purchaseStepsState = atom({
    key: "purchaseSteps",
    default: {},
});

const NO_STEPS = { activity: null, lastWrap: null, minBlock: 0, ended: 0 };

export const stepsOf = (all, owner) =>
    (owner && all[owner.toLowerCase()]) || NO_STEPS;

const withSteps = (all, owner, changes) => ({
    ...all,
    [owner.toLowerCase()]: { ...stepsOf(all, owner), ...changes },
});

export const BUSY_PHASES = ["checking", "signing", "mining"];

const isOpenStep = (activity) =>
    BUSY_PHASES.includes(activity?.phase) || activity?.phase === "unknown";

export const startStep = (run, phase) => (all) =>
    withSteps(all, run.owner, { activity: { run, phase } });

/** Move `run` on, unless it is no longer the step on record. */
export const moveStep = (run, activity) => (all) =>
    stepsOf(all, run.owner).activity?.run === run
        ? withSteps(all, run.owner, {
              activity: activity && { run, ...activity },
          })
        : all;

/** `run` mined in `receipt`; `failure` is set if it failed there. */
export const endStep =
    (run, receipt, failure = null) =>
    (all) => {
        const { activity, lastWrap, minBlock, ended } = stepsOf(all, run.owner);
        const onRecord = activity?.run === run;
        const wrapped = onRecord && !failure && run.step === "wrap";
        return withSteps(all, run.owner, {
            activity: onRecord ? failure && { run, ...failure } : activity,
            lastWrap: wrapped ? run : lastWrap,
            minBlock: Math.max(minBlock, receipt?.blockNumber ?? 0),
            ended: ended + 1,
        });
    };

/** Forget how the last step ended, but never one that is still open. */
export const clearFailure = (owner) => (all) => {
    const { activity } = stepsOf(all, owner);
    return !activity || isOpenStep(activity)
        ? all
        : withSteps(all, owner, { activity: null });
};

/** Say why `run` never started, unless the account has a step still open. */
export const noteFailure = (run, message) => (all) =>
    isOpenStep(stepsOf(all, run.owner).activity)
        ? all
        : withSteps(all, run.owner, {
              activity: { run, phase: "failed", message },
          });

/** What a dialog starts from: only a step that is still open carries over. */
export const openSteps = (owner) => (all) =>
    isOpenStep(stepsOf(all, owner).activity)
        ? all
        : withSteps(all, owner, { activity: null, lastWrap: null });

/**
 * Which steps stand between the buyer and the purchase, and which is next.
 *
 * `wrapped` says a wrap was already done for this purchase, so its step stays
 * listed as done instead of vanishing once the balance covers the total.
 *
 * The VC has to cover every fee still to come, not just the wrap's: the app
 * can't unwrap, so a buyer left with only WVC could not pay to go on.
 */
export function planPurchase({ tokenId, total, funds, fees, wrapped }) {
    const missing = shortfall(total, funds.balance);
    const isShort = !missing.isZero();
    const needsWrap = isShort && tokenId === "wvc";
    const affordable =
        !isShort ||
        (needsWrap &&
            funds.native.gte(
                missing.add(fees?.wrap ?? zero).add(fees?.later ?? zero)
            ));
    const approved = funds.allowance.gte(total);
    const next = needsWrap ? "wrap" : approved ? "buy" : "approve";

    const steps = [
        { id: "approve", state: approved ? "done" : "waiting" },
        { id: "buy", state: "waiting" },
    ];
    if (needsWrap || wrapped) {
        steps.unshift({ id: "wrap", state: "done" });
    }
    steps.find((step) => step.id === next).state = "current";

    return { missing, needsWrap, affordable, next, steps };
}

const STEP_NAMES = { wrap: "wrap", approve: "approval" };

/** The error and those inside it: wallets and ethers wrap the one that counts. */
const causesOf = (e, depth = 0) =>
    !e || typeof e !== "object" || depth > 5
        ? []
        : [
              e,
              ...[e.error, e.data, e.originalError, e.cause].flatMap((cause) =>
                  causesOf(cause, depth + 1)
              ),
          ];

/** Why the wallet or the node refused to send, or null if that isn't sure. */
function refusal(error) {
    if (error?.code === "NOT_SENT") return error.message;
    const causes = causesOf(error);
    const text = causes.map(({ message }) => message).join(" ");
    if (
        causes.some(
            ({ code }) => code === 4001 || code === "ACTION_REJECTED"
        ) ||
        /user (rejected|denied|cancell?ed)/i.test(text)
    ) {
        return "You rejected the request in your wallet.";
    }
    if (
        error?.code === "INSUFFICIENT_FUNDS" ||
        /insufficient funds/i.test(text)
    ) {
        return "Your account doesn't have enough VC for it and its network fee.";
    }
    if (
        /from address mismatch/.test(text) ||
        error?.operation === "overrides.from"
    ) {
        return "Your wallet is on another account. Close this dialog and open it again.";
    }
    if (error?.code === "UNPREDICTABLE_GAS_LIMIT") {
        return "VinuChain said it would fail. Reload the page and try again.";
    }
    return null;
}

/**
 * How a step ended, from what `handleTransaction` returned, whether the wallet
 * was asked to send and the hash it gave, for the buyer:
 * { phase: "done" | "failed" | "unsure" | "unknown", message?, hash?, receipt? }.
 *
 * "unknown" was sent, and its result could not be read. "unsure" may not even
 * have been sent: a wallet can report an error after broadcasting.
 */
export function stepOutcome(
    step,
    { success, receipt, error },
    { asked = true, hash: sentHash = null } = {}
) {
    const name = STEP_NAMES[step];
    const mined = receipt ?? error?.receipt;
    if (success && mined?.status !== 0) return { phase: "done", receipt };
    // ethers reports a sped-up transaction that failed as merely replaced.
    if (
        success ||
        (error?.code === "CALL_EXCEPTION" && mined) ||
        (error?.reason === "repriced" && mined?.status === 0)
    ) {
        return {
            phase: "failed",
            message: `The ${name} failed on VinuChain. You paid only its network fee.`,
            receipt: mined,
            hash: mined?.transactionHash,
        };
    }
    if (error?.code === "TRANSACTION_REPLACED") {
        return {
            phase: "failed",
            message: `The ${name} was cancelled or replaced from your wallet.`,
            receipt: mined,
            // Our own never mined; this is the one that did.
            hash: mined?.transactionHash,
        };
    }
    const hash = sentHash ?? error?.transactionHash;
    if (hash) return { phase: "unknown", hash };
    const reason = refusal(error) ?? (asked ? null : NO_ANSWER);
    return reason
        ? { phase: "failed", message: `The ${name} was not sent. ${reason}` }
        : {
              phase: "unsure",
              message: `Something went wrong, and we can't tell whether the ${name} was sent. Check your wallet's activity before you try again.`,
          };
}
