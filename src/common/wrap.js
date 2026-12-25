import { ethers } from "ethers";
import config from "../config";
import { formatError } from "./error";
import { estimateFee, parseTokenAmount } from "./utils";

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
            const head = await provider.getBlockNumber();
            if (head >= minBlock) return await readAt(head);
            failure = new Error(`Block ${minBlock} is not available yet.`);
        } catch (e) {
            failure = e;
        }
    }
    throw failure;
}

/** The network fee for wrapping `amount`, or null if the node won't quote it. */
export async function quoteWrapFee(provider, owner, amount) {
    const fee = await estimateFee(
        () => provider.estimateGas({ from: owner, ...depositRequest(amount) }),
        provider
    );
    return fee === null
        ? null
        : ethers.utils.parseUnits(fee, config.nativeCurrency.decimals);
}

/**
 * Refuse to sign on another network, where these addresses are not ours: VC's
 * place there is taken by another coin, and a deposit would be lost. Asked of
 * the wallet each time, because it can switch without telling the page.
 */
export async function requireVinuChain(walletProvider) {
    const chainId = await walletProvider.send("eth_chainId", []);
    if (Number(chainId) !== config.networks.main.chainId) {
        throw new Error(
            "Your wallet is on another network. Switch it to VinuChain and try again."
        );
    }
}

/**
 * Refuse while the account still has a transaction waiting to be mined. It may
 * be a wrap that the balance does not show yet, sent before a reload or from
 * another dialog, and a second one would wrap the same amount twice.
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
        throw new Error(
            "Your account has a transaction still waiting on VinuChain. Try again once it finishes."
        );
    }
}

/**
 * Wrap exactly `amount` of `owner`'s VC into WVC. Naming the owner makes ethers
 * refuse if the wallet has moved to another account.
 */
export async function sendDeposit(walletProvider, owner, amount) {
    await requireVinuChain(walletProvider);
    await requireNothingPending(walletProvider, owner);
    return walletProvider.getSigner().sendTransaction({
        ...depositRequest(amount),
        from: owner,
        chainId: config.networks.main.chainId,
    });
}

/**
 * Which steps stand between the buyer and the purchase, and which is next.
 *
 * `wrapped` says a wrap was already done for this purchase, so its step stays
 * listed as done instead of vanishing once the balance covers the total.
 */
export function planPurchase({ tokenId, total, funds, wrapFee, wrapped }) {
    const missing = shortfall(total, funds.balance);
    const isShort = !missing.isZero();
    const needsWrap = isShort && tokenId === "wvc";
    const affordable =
        !isShort ||
        (needsWrap && funds.native.gte(missing.add(wrapFee ?? zero)));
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

/** Why a step did not go through, for the buyer. */
export function stepFailure(step, error) {
    const name = STEP_NAMES[step];
    if (error?.code === "CALL_EXCEPTION") {
        return `The ${name} failed on VinuChain. You paid only its network fee.`;
    }
    if (error?.code === "TRANSACTION_REPLACED") {
        return `The ${name} was cancelled or replaced from your wallet.`;
    }
    return `The ${name} was not sent. ${formatError(error)}`;
}

/**
 * The hash of a transaction that was sent but whose outcome is unknown, or null
 * once it is known. ethers puts the hash on the error when the wallet accepted
 * the transaction and only looking it up failed.
 */
export const unresolvedHash = (error, sentHash) =>
    ["CALL_EXCEPTION", "TRANSACTION_REPLACED"].includes(error?.code)
        ? null
        : sentHash ?? error?.transactionHash ?? null;
