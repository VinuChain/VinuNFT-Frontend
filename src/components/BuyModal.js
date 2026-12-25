import React, { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { joiResolver } from "@hookform/resolvers/joi";
import ValidatedInput from "./ValidatedInput";
import schemas from "../common/schemas";
import { ethers } from "ethers";
import {
    currentWalletProvider,
    defaultReadProvider,
    useWalletProvider,
} from "../common/provider";
import config from "../config";
import { useTransactionHelper } from "../common/transaction_status";
import { formatTokenAmount } from "../common/utils";
import {
    planPurchase,
    purchaseTotal,
    quoteWrapFee,
    readFunds,
    requireVinuChain,
    sendDeposit,
    shortfall,
    stepFailure,
    unresolvedHash,
    withTimeout,
} from "../common/wrap";
import BridgeShortcut from "./BridgeShortcut";
import { settlementBreakdown, bpsToPercent } from "../common/settlement";
import ModalCard from "./ModalCard";
import ViewOnExplorer from "./ViewOnExplorer";

const defaultValues = {
    amount: 1,
};

const VC = config.nativeCurrency.symbol;

const formatVc = (amount) =>
    ethers.utils.formatUnits(amount, config.nativeCurrency.decimals);

const STATE_LABELS = {
    done: "Done",
    current: "Next",
    waiting: "Not started",
    checking: "Checking your balance...",
    signing: "Confirm in your wallet...",
    mining: "Waiting for VinuChain...",
    failed: "Not done",
    unknown: "Result unknown",
};

const BUSY_PHASES = ["checking", "signing", "mining"];

export default function BuyModal({
    nftType,
    nftId,
    isOpen,
    setIsOpen,
    onClose,
    maxAmount,
    sellerBalance,
    price,
    paymentToken,
}) {
    const [walletProvider] = useWalletProvider();
    const handleTransaction = useTransactionHelper();

    // Balance, allowance and VC, read together. null until they arrive; a read
    // that failed is `readFailed`, so it is never mistaken for one still going.
    const [funds, setFunds] = useState(null);
    const [readFailed, setReadFailed] = useState(false);
    const latestRead = useRef(0);
    // The block of the last step that mined; no later read may be older.
    const minBlock = useRef(0);

    // { amount, fee }: the fee is null when the node would not quote one.
    const [wrapQuote, setWrapQuote] = useState(null);
    // The last wrap that mined, so its step stays on the list.
    const [lastWrap, setLastWrap] = useState(null);
    // The step under way, or how the last one ended:
    // { run: { step, amount, owner }, phase, message?, hash? }.
    const [lastActivity, setActivity] = useState(null);
    // Both belong to the account that signed, not to one switched to since.
    const isCurrent = (run) => !funds || funds.owner === run.owner;
    const wrapped = lastWrap && isCurrent(lastWrap) ? lastWrap.amount : null;
    const activity =
        lastActivity && isCurrent(lastActivity.run) ? lastActivity : null;
    const busy = BUSY_PHASES.includes(activity?.phase);

    // Settlement terms, read from the same contracts that will perform the
    // split. null until loaded, so a breakdown is never shown as a guess.
    const [platformFeeBps, setPlatformFeeBps] = useState(null);
    const [royaltyBps, setRoyaltyBps] = useState(null);
    const [royaltyReceiver, setRoyaltyReceiver] = useState(null);

    const {
        register,
        formState: { isDirty, isValid, errors },
        handleSubmit,
        watch,
    } = useForm({
        defaultValues,
        mode: "onChange",
        resolver: joiResolver(schemas.buy),
    });

    const watchAmount = watch("amount", defaultValues.amount);

    const validAmount = () => watchAmount <= Math.min(maxAmount, sellerBalance);

    const closeModal = (data) => {
        if (data) {
            onClose(data.amount);
        }
        setIsOpen(false);
    };

    const total = purchaseTotal(price, watchAmount, paymentToken);
    const fundsPlan =
        total && funds
            ? planPurchase({ tokenId: paymentToken, total, funds, wrapped })
            : null;
    const wrapAmount = fundsPlan?.needsWrap
        ? fundsPlan.missing.toString()
        : null;
    // A quote for another amount is not this one's.
    const quote = wrapQuote?.amount === wrapAmount ? wrapQuote : null;
    const plan =
        fundsPlan && quote?.fee
            ? planPurchase({
                  tokenId: paymentToken,
                  total,
                  funds,
                  wrapFee: quote.fee,
                  wrapped,
              })
            : fundsPlan;

    /** Resolves to the funds, or null if the read failed or was overtaken. */
    async function loadFunds() {
        // Not the hook's provider: a step can end after the wallet has changed.
        const provider = currentWalletProvider();
        const read = ++latestRead.current;
        setReadFailed(false);
        if (!provider) return null;
        try {
            const next = await withTimeout(
                provider
                    .getSigner()
                    .getAddress()
                    .then((owner) =>
                        readFunds(defaultReadProvider, owner, paymentToken, {
                            minBlock: minBlock.current,
                        })
                    )
            );
            if (read !== latestRead.current) return null;
            setFunds(next);
            return next;
        } catch (e) {
            console.log(e);
            if (read === latestRead.current) {
                setFunds(null);
                setReadFailed(true);
            }
            return null;
        }
    }

    // Every listing mounts a closed modal, so nothing is read until it opens.
    useEffect(() => {
        if (!isOpen || !walletProvider) return undefined;
        // A step that outlived the dialog is still under way.
        if (!busy && activity?.phase !== "unknown") {
            setActivity(null);
            setLastWrap(null);
        }
        setFunds(null);
        loadFunds();
        return () => {
            latestRead.current++;
        };
    }, [isOpen, walletProvider, paymentToken]);

    useEffect(() => {
        if (!isOpen || !wrapAmount || funds.native.lt(wrapAmount)) {
            return undefined;
        }
        let stale = false;
        withTimeout(quoteWrapFee(defaultReadProvider, funds.owner, wrapAmount))
            .catch(() => null)
            .then((fee) => {
                if (!stale) setWrapQuote({ amount: wrapAmount, fee });
            });
        return () => {
            stale = true;
        };
    }, [isOpen, funds, wrapAmount]);

    // A failure is about the amount it was tried with.
    useEffect(() => {
        setActivity((latest) => (latest?.phase === "failed" ? null : latest));
    }, [watchAmount]);

    const retryReads = () => {
        setWrapQuote(null);
        setFunds(null);
        loadFunds();
    };

    // The step mined, so nothing read before its block counts any more.
    const seenBlock = (receipt) => {
        minBlock.current = Math.max(
            minBlock.current,
            receipt?.blockNumber ?? 0
        );
    };

    // Applies only while `run` is still the step on record: one that ends after
    // another account has started its own must not overwrite it.
    const updateRun = (run, next) =>
        setActivity((latest) =>
            latest?.run === run ? next && { run, ...next } : latest
        );

    async function finishStep(run, receipt) {
        seenBlock(receipt);
        if (run.step === "wrap") setLastWrap(run);
        await loadFunds();
        updateRun(run, null);
    }

    async function runStep(run, send, name) {
        let sentHash = null;
        setActivity({ run, phase: "signing" });
        const { success, receipt, error } = await handleTransaction(
            async () => {
                const transaction = await send();
                sentHash = transaction.hash;
                updateRun(run, { phase: "mining", hash: sentHash });
                return transaction;
            },
            name
        );
        if (success) {
            await finishStep(run, receipt);
            return;
        }
        // Sent, but the result could not be read. Offering the step again
        // here could wrap the same amount twice.
        const hash = unresolvedHash(error, sentHash);
        if (hash) {
            updateRun(run, { phase: "unknown", hash });
            return;
        }
        if (error?.receipt) {
            seenBlock(error.receipt);
            await loadFunds();
        }
        updateRun(run, {
            phase: "failed",
            message: stepFailure(run.step, error),
            // Only a transaction that mined has a receipt. If the wallet
            // replaced ours, this is the one that did.
            hash: error?.receipt?.transactionHash,
        });
    }

    async function checkAgain() {
        const { run, hash } = activity;
        updateRun(run, { phase: "mining", hash });
        const receipt = await withTimeout(
            defaultReadProvider.getTransactionReceipt(hash)
        ).catch(() => null);
        if (!receipt) {
            updateRun(run, { phase: "unknown", hash });
        } else if (receipt.status === 0) {
            seenBlock(receipt);
            await loadFunds();
            updateRun(run, {
                phase: "failed",
                message: stepFailure(run.step, { code: "CALL_EXCEPTION" }),
                hash,
            });
        } else {
            await finishStep(run, receipt);
        }
    }

    async function wrap() {
        const { owner } = funds;
        const run = { step: "wrap", amount: plan.missing, owner };
        setActivity({ run, phase: "checking" });
        // Read again right before signing, so the wrap is the shortfall as it
        // is now and not as it was when the dialog opened.
        const fresh = await loadFunds();
        if (!fresh) {
            updateRun(run, null);
            return;
        }
        if (
            fresh.owner !== owner ||
            !shortfall(total, fresh.balance).eq(run.amount)
        ) {
            updateRun(run, {
                phase: "failed",
                message:
                    "Your balance changed, so nothing was sent. Check the new amounts and try again.",
            });
            return;
        }
        await runStep(
            run,
            () => sendDeposit(walletProvider, owner, run.amount),
            `Wrap ${formatVc(run.amount)} ${VC}`
        );
    }

    async function approve() {
        const { owner } = funds;
        const send = async () => {
            await requireVinuChain(walletProvider);
            return new ethers.Contract(
                config.tokens[paymentToken].address,
                ["function approve(address,uint256)"],
                walletProvider.getSigner()
            ).approve(config.contractAddresses.v1.marketplace, total, {
                from: owner,
            });
        };
        await runStep(
            { step: "approve", amount: total, owner },
            send,
            `Approve ${totalAmount} ${paymentTokenSymbol}`
        );
    }

    async function querySettlementTerms() {
        if (!nftType) return;
        try {
            const marketplace = new ethers.Contract(
                config.contractAddresses.v1.marketplace,
                ["function platformFeePercentage() view returns (uint16)"],
                defaultReadProvider
            );
            const nft = new ethers.Contract(
                config.contractAddresses.v1[nftType],
                [
                    "function royaltyInfo(uint256,uint256) view returns (address,uint256)",
                ],
                defaultReadProvider
            );

            const fee = await marketplace.platformFeePercentage();
            // Quote the royalty against a round denominator so the rate can be
            // reapplied to whatever quantity the buyer picks. The contract
            // quotes it against the post-fee remainder at settlement time.
            const [receiver, quoted] = await nft.royaltyInfo(nftId, 10000);

            setPlatformFeeBps(Number(fee));
            setRoyaltyBps(Number(quoted.toString()));
            setRoyaltyReceiver(receiver);
        } catch (e) {
            // Leaving these null hides the breakdown rather than showing a
            // figure that may not match settlement.
            setPlatformFeeBps(null);
            setRoyaltyBps(null);
        }
    }
    useEffect(() => {
        querySettlementTerms();
    }, [nftType, nftId]);

    if (!isOpen) return <></>;

    const paymentTokenSymbol = config.tokens[paymentToken].symbol;
    const totalAmount = total && formatTokenAmount(total, paymentToken);
    const hasValidTotal = total !== null && errors.amount === undefined;
    // Mirrors Marketplace._handleFunds exactly; parity with 128 executed
    // purchases is asserted in test/settlementParity.test.mjs.
    const feeBreakdown =
        hasValidTotal && platformFeeBps !== null && royaltyBps !== null
            ? (() => {
                  const remainder = total.sub(
                      total.mul(platformFeeBps).div(10000)
                  );
                  return settlementBreakdown({
                      total,
                      platformFeeBps,
                      royaltyAmount: remainder.mul(royaltyBps).div(10000),
                      royaltyReceiver,
                  });
              })()
            : null;
    const quoteFailed =
        !busy && plan?.needsWrap && plan.affordable && quote?.fee === null;
    const disableAction =
        (!isValid && isDirty) ||
        !validAmount() ||
        busy ||
        !plan?.affordable ||
        // The fee has to be on screen before the wallet asks for a signature.
        (plan.needsWrap && !quote?.fee);

    const stepLabels = {
        wrap: `Wrap ${formatVc(
            plan?.needsWrap ? plan.missing : wrapped ?? 0
        )} ${VC} into WVC`,
        approve: `Approve ${totalAmount} ${paymentTokenSymbol}`,
        buy: "Buy the NFT",
    };
    const stepState = ({ id, state }) =>
        activity?.run.step === id && state !== "done" ? activity.phase : state;

    const footer = () => {
        if (activity?.phase === "unknown") {
            return { label: "Check again", onClick: checkAgain };
        }
        if (busy) {
            return { label: STATE_LABELS[activity.phase], disabled: true };
        }
        if (total && !plan) {
            return {
                label: readFailed ? "Balance unavailable" : "Loading...",
                disabled: true,
            };
        }
        const label = {
            wrap: stepLabels.wrap,
            approve: stepLabels.approve,
            buy: "Buy",
        }[plan?.next ?? "buy"];
        const onClick = { wrap, approve, buy: handleSubmit(closeModal) }[
            plan?.next ?? "buy"
        ];
        return { label, onClick, disabled: disableAction };
    };
    const action = footer();

    return (
        // Above the transaction toasts (z-index 9999). On a phone they span the
        // bottom of the screen and covered the button for the next step, while
        // this dialog already shows how each step went.
        <div style={{ position: "relative", zIndex: 10000 }}>
            <ModalCard title="Buy NFT" onDismiss={() => closeModal(null, null)}>
                <section className="modal-card-body">
                    <p>Listed quantity: {maxAmount}</p>
                    {sellerBalance < maxAmount ? (
                        <p>Seller's balance: {sellerBalance}</p>
                    ) : (
                        <></>
                    )}
                    <p>Price: {price}</p>
                    <ValidatedInput
                        label="Amount"
                        name="amount"
                        type="number"
                        step="1"
                        min="1"
                        // Not `disabled`: the form drops a disabled field's value.
                        readOnly={busy || activity?.phase === "unknown"}
                        errors={errors}
                        register={register}
                    />
                    {hasValidTotal ? (
                        <>
                            <p>
                                Total: {totalAmount} {paymentTokenSymbol}
                            </p>
                            {funds ? (
                                <p>
                                    Your balance:{" "}
                                    {formatTokenAmount(
                                        funds.balance,
                                        paymentToken
                                    )}{" "}
                                    {paymentTokenSymbol}
                                    {plan.needsWrap
                                        ? ` and ${formatVc(funds.native)} ${VC}`
                                        : ""}
                                </p>
                            ) : readFailed ? (
                                <></>
                            ) : (
                                <p>Your balance: Loading...</p>
                            )}
                            {feeBreakdown ? (
                                <div
                                    className="content is-small mt-2"
                                    data-testid="fee-breakdown"
                                >
                                    <p className="mb-1">
                                        <strong>Where your payment goes</strong>
                                    </p>
                                    <ul className="mb-1">
                                        <li>
                                            Creator royalty (
                                            {bpsToPercent(royaltyBps)}%):{" "}
                                            {formatTokenAmount(
                                                feeBreakdown.creatorFee.toString(),
                                                paymentToken
                                            )}{" "}
                                            {paymentTokenSymbol}
                                        </li>
                                        <li>
                                            Platform fee (
                                            {bpsToPercent(platformFeeBps)}%):{" "}
                                            {formatTokenAmount(
                                                feeBreakdown.platformFee.toString(),
                                                paymentToken
                                            )}{" "}
                                            {paymentTokenSymbol}
                                        </li>
                                        <li>
                                            Seller receives:{" "}
                                            {formatTokenAmount(
                                                feeBreakdown.sellerProceeds.toString(),
                                                paymentToken
                                            )}{" "}
                                            {paymentTokenSymbol}
                                        </li>
                                    </ul>
                                    <p className="is-italic">
                                        You pay {totalAmount}{" "}
                                        {paymentTokenSymbol} in total. The
                                        royalty is taken from the amount left
                                        after the platform fee.
                                    </p>
                                </div>
                            ) : (
                                <></>
                            )}
                            <BridgeShortcut
                                token={paymentTokenSymbol}
                                direction="into"
                                variant="quiet"
                            />
                        </>
                    ) : (
                        <p>Total: </p>
                    )}
                    {readFailed || quoteFailed ? (
                        <div
                            className="notification is-danger mt-4"
                            role="alert"
                            data-testid="buy-read-error"
                        >
                            <p>
                                <b>Error</b>:{" "}
                                {readFailed
                                    ? "We couldn't read your balance from VinuChain."
                                    : "We couldn't get the network fee for the wrap from VinuChain."}{" "}
                                Check your connection and try again.
                            </p>
                            <button
                                type="button"
                                className="button is-small mt-2"
                                onClick={retryReads}
                            >
                                Retry
                            </button>
                        </div>
                    ) : (
                        <></>
                    )}
                    {hasValidTotal && plan && !busy && !plan.affordable ? (
                        <p className="notification is-danger mt-4">
                            <b>Error</b>: Insufficient balance.{" "}
                            {plan.needsWrap && quote?.fee
                                ? `Wrapping also needs about ${formatVc(
                                      quote.fee
                                  )} ${VC} for the network fee. `
                                : ""}
                        </p>
                    ) : (
                        <></>
                    )}
                    {hasValidTotal && plan && (busy || plan.affordable) ? (
                        <ol
                            className="mt-4 ml-5"
                            aria-label="Steps to buy"
                            aria-live="polite"
                            data-testid="buy-steps"
                        >
                            {plan.steps.map((step) => (
                                <li
                                    key={step.id}
                                    className="mb-2"
                                    data-step={step.id}
                                    data-state={stepState(step)}
                                >
                                    {stepLabels[step.id]}:{" "}
                                    <strong>
                                        {STATE_LABELS[stepState(step)]}
                                    </strong>
                                    {step.id === "wrap" && plan.needsWrap ? (
                                        <p className="is-size-7">
                                            {quote?.fee
                                                ? `Network fee: about ${formatVc(
                                                      quote.fee
                                                  )} ${VC}. Approving and buying each have their own fee, so keep some ${VC} for them.`
                                                : quoteFailed
                                                ? "Network fee: unavailable"
                                                : "Network fee: Loading..."}
                                        </p>
                                    ) : (
                                        <></>
                                    )}
                                </li>
                            ))}
                        </ol>
                    ) : (
                        <></>
                    )}
                    {activity?.phase === "failed" ? (
                        <p
                            className="notification is-danger"
                            role="alert"
                            style={{ overflowWrap: "anywhere" }}
                        >
                            <b>Error</b>: {activity.message}
                            {activity.run.step === "approve" && wrapped
                                ? " Your wrapped WVC is in your wallet."
                                : ""}
                        </p>
                    ) : (
                        <></>
                    )}
                    {activity?.phase === "unknown" ? (
                        <p className="notification is-warning" role="alert">
                            Your wallet sent this step, but we couldn't read its
                            result. Check again before you do anything else, so
                            you don't pay twice. If your wallet says it was
                            cancelled, reload this page.
                        </p>
                    ) : (
                        <></>
                    )}
                    {validAmount() ? (
                        <></>
                    ) : (
                        <p className="notification is-danger">
                            <b>Error</b>:
                            {watchAmount <= maxAmount
                                ? ` Cannot buy more tokens than the seller's balance (${sellerBalance}).`
                                : ` Cannot buy more tokens than the listed amount (${maxAmount}).`}
                        </p>
                    )}
                    {/* The toasts with this link are behind the dialog. */}
                    {activity?.hash ? (
                        <p className="mt-2">
                            <ViewOnExplorer hash={activity.hash} />
                        </p>
                    ) : (
                        <></>
                    )}
                </section>
                <footer className="modal-card-foot">
                    <button
                        className="button is-black"
                        disabled={action.disabled}
                        onClick={action.onClick}
                        style={{ height: "auto", whiteSpace: "normal" }}
                    >
                        {action.label}
                    </button>
                </footer>
            </ModalCard>
        </div>
    );
}
