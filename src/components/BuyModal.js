import React, { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { joiResolver } from "@hookform/resolvers/joi";
import { minAmount, positiveQuantity } from "../common/amounts";
import ValidatedInput from "./ValidatedInput";
import schemas from "../common/schemas";
import { ethers } from "ethers";
import { useRecoilState } from "recoil";
import {
    currentWalletProvider,
    defaultReadProvider,
    useWalletProvider,
} from "../common/provider";
import config from "../config";
import { useTransactionHelper } from "../common/transaction_status";
import { formatFee, formatTokenAmount } from "../common/utils";
import {
    BUSY_PHASES,
    checkBeforeWrap,
    clearFailure,
    endStep,
    moveStep,
    noteFailure,
    notSent,
    openSteps,
    planPurchase,
    purchaseStepsState,
    purchaseTotal,
    quoteFees,
    readFunds,
    sendApproval,
    sendDeposit,
    shortfall,
    startStep,
    stepOutcome,
    stepsOf,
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
    unsure: "Check your wallet",
    unknown: "Result unknown",
};

// How long a sent step may take before the buyer is told its result is unknown.
// It is still watched after that. Blocks take seconds.
const RESULT_WAIT_MS = 90000;
// How long a wallet may take before the buyer is told what to do if it shows no
// request. It is still waited for after that.
const SIGNING_WAIT_MS = 60000;
// How often an open dialog looks for a result it could not read.
const RECHECK_MS = 10000;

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

    // The connected account, as the wallet last named it. Its steps are shared
    // with every other listing's dialog.
    const [owner, setOwner] = useState(null);
    const [allSteps, setSteps] = useRecoilState(purchaseStepsState);
    const latestSteps = useRef(allSteps);
    latestSteps.current = allSteps;
    const { activity, lastWrap, ended } = stepsOf(allSteps, owner);
    const wrapped = lastWrap?.amount ?? null;

    // Balance, allowance and VC, read together. null until they arrive; a read
    // that failed is `readFailed`, so it is never mistaken for one still going:
    // "wallet" if the wallet named no account, "funds" if VinuChain's read did.
    const [funds, setFunds] = useState(null);
    const [readFailed, setReadFailed] = useState(null);
    const latestRead = useRef(0);
    // A step has ended since these funds were read, so they are being read again.
    const refreshing = funds !== null && funds.ended !== ended;
    const busy = refreshing || BUSY_PHASES.includes(activity?.phase);

    // { amount, fees }: the fees are null when the node would not quote them.
    const [feeQuote, setFeeQuote] = useState(null);
    const footerRef = useRef(null);
    // Keep focus on the first read and retries. Only a different confirmed
    // buyer needs a new button, so a press in progress cannot carry over.
    const lastBuyer = useRef(null);
    const [buttonKey, setButtonKey] = useState(0);
    // Set from a click until the step it starts is on record, because a second
    // click can come before the button is drawn as busy.
    const starting = useRef(false);
    // The click whose step has not reached the wallet, as { run, closed }.
    const unasked = useRef(null);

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

    const watchAmount = positiveQuantity(watch("amount", defaultValues.amount));

    const limit = minAmount(maxAmount, sellerBalance);
    const validAmount = () =>
        watchAmount != null && limit != null && watchAmount <= limit;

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
    const quote = feeQuote?.amount === wrapAmount ? feeQuote : null;
    const plan =
        fundsPlan && quote?.fees
            ? planPurchase({
                  tokenId: paymentToken,
                  total,
                  funds,
                  fees: quote.fees,
                  wrapped,
              })
            : fundsPlan;

    /**
     * Resolves to the funds, or null if the read failed or was overtaken. They
     * are never older than `minBlock` or the last step that mined.
     */
    async function loadFunds({ opening = false, minBlock = 0 } = {}) {
        // Not the hook's provider: the wallet can have changed since.
        const provider = currentWalletProvider();
        const read = ++latestRead.current;
        setReadFailed(null);
        if (!provider) return null;
        let failure = "wallet";
        try {
            const account = await withTimeout(
                provider.getSigner().getAddress()
            );
            if (read !== latestRead.current) return null;
            if (lastBuyer.current && lastBuyer.current !== account) {
                setButtonKey((key) => key + 1);
            }
            lastBuyer.current = account;
            failure = "funds";
            if (opening) {
                setOwner(account);
                setSteps(openSteps(account));
            }
            const seen = stepsOf(latestSteps.current, account);
            const next = {
                ...(await withTimeout(
                    readFunds(defaultReadProvider, account, paymentToken, {
                        minBlock: Math.max(seen.minBlock, minBlock),
                    })
                )),
                ended: seen.ended,
            };
            if (read !== latestRead.current) return null;
            setOwner(account);
            setFunds(next);
            return next;
        } catch (e) {
            console.log(e);
            if (read === latestRead.current) {
                setFunds(null);
                setReadFailed(failure);
            }
            return null;
        }
    }

    // Every listing mounts a closed modal, so nothing is read until it opens.
    useEffect(() => {
        if (!isOpen) lastBuyer.current = null;
        if (!isOpen || !walletProvider) return undefined;
        loadFunds({ opening: true });
        return () => {
            latestRead.current++;
            cancelUnasked();
            // Kept, they would look out of date on reopening, and that second
            // read would overtake the opening one.
            setOwner(null);
            setFunds(null);
        };
    }, [isOpen, walletProvider, paymentToken]);

    // Whichever dialog started the step, the open one reads again when it ends.
    // A closed one has no funds, so nothing there is out of date.
    useEffect(() => {
        if (refreshing) loadFunds();
    }, [refreshing, ended]);

    useEffect(() => {
        if (!isOpen || !wrapAmount || funds.native.lt(wrapAmount)) {
            return undefined;
        }
        let stale = false;
        withTimeout(
            quoteFees(defaultReadProvider, funds.owner, {
                amount: wrapAmount,
                total,
                approved: funds.allowance.gte(total),
            })
        )
            .catch(() => null)
            .then((fees) => {
                if (!stale) setFeeQuote({ amount: wrapAmount, fees });
            });
        return () => {
            stale = true;
        };
    }, [isOpen, funds, wrapAmount]);

    // A failure is about the amount it was tried with.
    useEffect(() => {
        if (owner) setSteps(clearFailure(owner));
    }, [watchAmount]);

    useEffect(() => {
        starting.current = false;
    }, [activity]);

    // The toast is told the result as soon as it can be read, so look for it
    // here too instead of waiting for a click.
    useEffect(() => {
        if (!isOpen || activity?.phase !== "unknown") return undefined;
        const { run, hash } = activity;
        const timer = setInterval(async () => {
            const receipt = await readReceipt(hash);
            if (receipt) finishStep(run, hash, receipt);
        }, RECHECK_MS);
        return () => clearInterval(timer);
    }, [isOpen, activity]);

    const retryReads = () => {
        // The Retry button goes away, so keep the keyboard in the dialog.
        footerRef.current.focus();
        setFeeQuote(null);
        setFunds(null);
        loadFunds({ opening: owner === null });
    };

    /** Put `run` on record, until the wallet is asked or the dialog closes. */
    function beginStep(run, phase) {
        starting.current = true;
        unasked.current = { run, closed: false };
        setSteps(startStep(run, phase));
        return unasked.current;
    }

    // Closing the dialog, or another wallet or network, calls off a step the
    // wallet has not been asked for.
    function cancelUnasked() {
        const click = unasked.current;
        if (!click) return;
        click.closed = true;
        unasked.current = null;
        starting.current = false;
        setSteps(moveStep(click.run, null));
    }

    async function runStep(click, send, name) {
        const { run } = click;
        const sent = { asked: false, hash: null };
        let slow;
        const onAsk = () => {
            if (click.closed) {
                throw notSent(
                    "This step was called off before your wallet was asked, so nothing was sent."
                );
            }
            unasked.current = null;
            sent.asked = true;
            slow = setTimeout(
                () => setSteps(moveStep(run, { phase: "signing", slow: true })),
                SIGNING_WAIT_MS
            );
        };
        const onHash = (hash) => {
            sent.hash = hash;
            clearTimeout(slow);
            setSteps(moveStep(run, { phase: "mining", hash }));
            slow = setTimeout(
                () => setSteps(moveStep(run, { phase: "unknown", hash })),
                RESULT_WAIT_MS
            );
        };
        const result = await handleTransaction(
            () => send({ onAsk, onHash }),
            name
        );
        clearTimeout(slow);
        if (unasked.current === click) unasked.current = null;
        const { receipt, ...outcome } = stepOutcome(run.step, result, sent);
        if (outcome.phase === "done") {
            setSteps(endStep(run, receipt));
        } else if (receipt) {
            setSteps(endStep(run, receipt, outcome));
        } else {
            setSteps(moveStep(run, outcome));
        }
    }

    const readReceipt = (hash) =>
        withTimeout(defaultReadProvider.getTransactionReceipt(hash)).catch(
            () => null
        );

    function finishStep(run, hash, receipt) {
        const { phase, message } = stepOutcome(run.step, {
            success: true,
            receipt,
        });
        setSteps(
            endStep(
                run,
                receipt,
                phase === "done" ? null : { phase, message, hash }
            )
        );
    }

    async function checkAgain() {
        const { run, hash } = activity;
        setSteps(moveStep(run, { phase: "mining", hash }));
        const receipt = await readReceipt(hash);
        if (receipt) finishStep(run, hash, receipt);
        else setSteps(moveStep(run, { phase: "unknown", hash }));
    }

    async function wrap() {
        if (starting.current) return;
        const amount = plan.missing;
        const needed = amount.add(quote.fees.wrap).add(quote.fees.later);
        const run = {
            step: "wrap",
            amount,
            owner: funds.owner,
            label: stepLabels.wrap,
        };
        const click = beginStep(run, "checking");
        // Read again right before signing, so the wrap is the shortfall as it
        // is now and not as it was when the dialog opened. The wallet is asked
        // first: a wrap it was still waiting for has to show in that balance.
        let before;
        try {
            before = await withTimeout(
                checkBeforeWrap(walletProvider, run.owner)
            );
        } catch (error) {
            console.log(error);
            setSteps(
                moveStep(
                    run,
                    stepOutcome(run.step, { error }, { asked: false })
                )
            );
            return;
        }
        // Reading now would overtake the dialog that is open instead.
        if (click.closed) return;
        const fresh = await loadFunds({ minBlock: before.minBlock });
        // By now `starting` may belong to a newer click.
        if (click.closed) return;
        if (!fresh || fresh.owner !== run.owner) {
            starting.current = false;
            setSteps(moveStep(run, null));
            if (fresh) {
                setSteps(
                    noteFailure(
                        { ...run, owner: fresh.owner },
                        "Your wallet moved to another account, so nothing was sent. Check the new amounts and try again."
                    )
                );
            }
            return;
        }
        if (
            !shortfall(total, fresh.balance).eq(amount) ||
            fresh.native.lt(needed)
        ) {
            setSteps(
                moveStep(run, {
                    phase: "failed",
                    message:
                        "Your balance changed, so nothing was sent. Check the new amounts and try again.",
                })
            );
            return;
        }
        setSteps(moveStep(run, { phase: "signing" }));
        await runStep(
            click,
            (reports) =>
                sendDeposit(
                    walletProvider,
                    run.owner,
                    amount,
                    before.sentBefore,
                    reports
                ),
            `Wrap ${formatVc(amount)} ${VC}`
        );
    }

    async function approve() {
        if (starting.current) return;
        const run = {
            step: "approve",
            amount: total,
            owner: funds.owner,
            label: stepLabels.approve,
        };
        await runStep(
            beginStep(run, "signing"),
            (reports) =>
                sendApproval(
                    walletProvider,
                    run.owner,
                    paymentToken,
                    total,
                    reports
                ),
            stepLabels.approve
        );
    }

    async function querySettlementTerms(isCurrent) {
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
            if (!isCurrent()) return;
            // Quote the royalty against a round denominator so the rate can be
            // reapplied to whatever quantity the buyer picks. The contract
            // quotes it against the post-fee remainder at settlement time.
            const [receiver, quoted] = await nft.royaltyInfo(nftId, 10000);

            if (!isCurrent()) return;
            setPlatformFeeBps(Number(fee));
            setRoyaltyBps(Number(quoted.toString()));
            setRoyaltyReceiver(receiver);
        } catch (e) {
            if (!isCurrent()) return;
            // Leaving these null hides the breakdown rather than showing a
            // figure that may not match settlement.
            setPlatformFeeBps(null);
            setRoyaltyBps(null);
        }
    }
    useEffect(() => {
        let current = true;
        querySettlementTerms(() => current);
        return () => {
            current = false;
        };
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
        !busy && plan?.needsWrap && plan.affordable && quote?.fees === null;
    const disableAction =
        (!isValid && isDirty) ||
        !validAmount() ||
        busy ||
        !plan?.affordable ||
        // The fees have to be on screen before the wallet asks for a signature.
        (plan.needsWrap && !quote?.fees);

    const stepLabels = {
        wrap: `Wrap ${formatVc(
            plan?.needsWrap ? plan.missing : wrapped ?? 0
        )} ${VC} into WVC`,
        approve: `Approve ${totalAmount} ${paymentTokenSymbol}`,
        buy: "Buy the NFT",
    };
    // A step still open may be from another listing's dialog, for its amount.
    const inProgress =
        BUSY_PHASES.includes(activity?.phase) || activity?.phase === "unknown";
    if (inProgress) stepLabels[activity.run.step] = activity.run.label;
    const stepState = ({ id, state }) => {
        if (activity?.run.step === id && state !== "done") {
            return activity.phase;
        }
        return refreshing && state === "current" ? "checking" : state;
    };

    const footer = () => {
        if (activity?.phase === "unknown") {
            return { label: "Check again", onClick: checkAgain };
        }
        if (busy) {
            return {
                label: STATE_LABELS[inProgress ? activity.phase : "checking"],
                disabled: true,
            };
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
                <section className="modal-card-body nft-quantity">
                    <p>Listed quantity: {maxAmount?.toString()}</p>
                    {sellerBalance == null ? (
                        <p>
                            {sellerBalance === null
                                ? "The seller's balance is unavailable. Close this dialog and check the listings again."
                                : "Checking the seller's balance…"}
                        </p>
                    ) : sellerBalance < maxAmount ? (
                        <p>Seller's balance: {sellerBalance.toString()}</p>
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
                        readOnly={busy || inProgress}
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
                                {readFailed === "wallet"
                                    ? "Your wallet didn't share an account. Unlock it and try again."
                                    : readFailed
                                    ? "We couldn't read your balance from VinuChain. Check your connection and try again."
                                    : "We couldn't get the network fees from VinuChain. Check your connection and try again."}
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
                    {hasValidTotal &&
                    plan &&
                    !busy &&
                    !inProgress &&
                    !plan.affordable ? (
                        <p className="notification is-danger mt-4" role="alert">
                            <b>Error</b>: Insufficient balance.{" "}
                            {plan.needsWrap && quote?.fees
                                ? `You also need about ${formatFee(
                                      quote.fees.wrap.add(quote.fees.later)
                                  )} ${VC} for the network fees of all the steps. `
                                : ""}
                        </p>
                    ) : (
                        <></>
                    )}
                    {hasValidTotal && plan?.needsWrap ? (
                        <p className="mt-4">
                            This listing is paid in WVC, which is {VC} in token
                            form. 1 {VC} always wraps into 1 WVC.
                        </p>
                    ) : (
                        <></>
                    )}
                    {hasValidTotal &&
                    plan &&
                    (busy || inProgress || plan.affordable) ? (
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
                                    aria-atomic="true"
                                    data-step={step.id}
                                    data-state={stepState(step)}
                                >
                                    {stepLabels[step.id]}:{" "}
                                    <strong>
                                        {STATE_LABELS[stepState(step)]}
                                    </strong>
                                    {step.id === "wrap" && plan.needsWrap ? (
                                        <p className="is-size-7">
                                            {quote?.fees
                                                ? `Network fee: about ${formatFee(
                                                      quote.fees.wrap
                                                  )} ${VC}. The steps after it cost up to about ${formatFee(
                                                      quote.fees.later
                                                  )} ${VC} more.`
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
                    {["failed", "unsure"].includes(activity?.phase) ? (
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
                    {activity?.slow ? (
                        <p className="notification is-warning" role="alert">
                            Your wallet hasn't answered yet. If it shows no
                            request, reload this page, and check your wallet's
                            activity before you try again.
                        </p>
                    ) : (
                        <></>
                    )}
                    {activity?.phase === "unknown" ? (
                        <p className="notification is-warning" role="alert">
                            Your wallet sent "{activity.run.label}", but we
                            couldn't read its result yet. Check again before you
                            do anything else, so you don't pay twice. If your
                            wallet says it was cancelled or sped up, or no
                            longer shows it, reload this page.
                        </p>
                    ) : (
                        <></>
                    )}
                    {watchAmount == null || limit == null || validAmount() ? (
                        <></>
                    ) : (
                        <p className="notification is-danger" role="alert">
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
                    {/* Not `disabled`: this button has the focus while a step
                        runs, and a disabled one would drop it. */}
                    <button
                        key={buttonKey}
                        ref={footerRef}
                        type="button"
                        className="button is-black"
                        aria-disabled={Boolean(action.disabled)}
                        onClick={action.disabled ? undefined : action.onClick}
                        style={{
                            height: "auto",
                            whiteSpace: "normal",
                            ...(action.disabled && {
                                opacity: 0.5,
                                cursor: "not-allowed",
                            }),
                        }}
                    >
                        {action.label}
                    </button>
                </footer>
            </ModalCard>
        </div>
    );
}
