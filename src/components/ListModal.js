import React, { useState, useEffect, useRef } from "react";
import { useForm } from "react-hook-form";
import { joiResolver } from "@hookform/resolvers/joi";
import {
    minAmount,
    positiveQuantity,
    subtractAmounts,
} from "../common/amounts";
import ValidatedInput from "./ValidatedInput";
import schemas from "../common/schemas";
import { useTransactionHelper } from "../common/transaction_status";
import { atom, useRecoilState, useSetRecoilState } from "recoil";
import { formatError, standardErrorState } from "../common/error";
import config from "../config";
import { settlementBreakdown, bpsToPercent } from "../common/settlement";
import {
    exceedsTokenDecimals,
    formatTokenAmount,
    parseTokenAmount,
} from "../common/utils";
import {
    currentWalletProvider,
    defaultReadProvider,
    useReadProvider,
    useWalletProvider,
} from "../common/provider";
import { withTimeout } from "../common/wrap";
import { ethers } from "ethers";
import { v1 } from "../common/abi";
import BridgeShortcut from "./BridgeShortcut";
import { AvailableBalance } from "./FulfillabilityInfo";
import ModalCard from "./ModalCard";
import ActionButton from "./ActionButton";

const defaultValues = {
    amount: 1,
    price: "0.1", // Important: this is a string, not a number. That's because Ether prices are strings
};

// How long an approval may take before the seller is told what to do about it.
const APPROVAL_WAIT_MS = 60000;
// How often an open dialog then looks whether it has gone through.
const RECHECK_MS = 10000;

// How far each approval asked for here has come, by collection and account. An
// approval covers the whole collection, so another token's dialog must not ask
// for a second one. "pending" is in the wallet or on its way. "late" has taken
// too long, or was sent and its result could not be read. It may still go
// through then. "mined" counts until the chain has been read again.
const approvalProgressState = atom({
    key: "approvalProgress",
    default: {},
});
// Approvals known to be there, counted so an older read can't undo one.
const approvalsSeen = {};
// The latest open request for each approval. A second click can come before the
// state above reaches the button, and an older request can end after a newer
// one has begun.
const approvalRequests = {};

export default function ListModal({
    nftType,
    isOpen,
    setIsOpen,
    onClose,
    balance,
    availableAmount,
    retryListings,
    id,
    walletAddress,
    onUpdate,
}) {
    // Settlement terms read from the contracts that will perform the split, so
    // a seller sees what they will actually receive before they list.
    const [platformFeeBps, setPlatformFeeBps] = useState(null);
    const [royaltyBps, setRoyaltyBps] = useState(null);
    const [royaltyReceiver, setRoyaltyReceiver] = useState(null);

    const nftAddress = config.contractAddresses.v1[nftType];
    const nftABI = v1[nftType];
    const marketplaceAddress = config.contractAddresses.v1.marketplace;
    const [readProvider] = useReadProvider();
    // The closed dialog stays mounted, to remember an approval on its way. A
    // visitor with nothing to list needs none of its reads.
    const needed = isOpen || balance > 0;

    const {
        register,
        formState: { isDirty, isValid, errors },
        handleSubmit,
        watch,
    } = useForm({
        defaultValues,
        mode: "onChange",
        resolver: joiResolver(schemas.list),
    });

    const watchAmount = positiveQuantity(watch("amount"));
    const watchPrice = watch("price");
    const watchPaymentToken = watch("paymentToken");
    const selectedPaymentToken =
        watchPaymentToken || Object.keys(config.tokens)[0];
    const selectedPaymentTokenSymbol =
        config.tokens[selectedPaymentToken]?.symbol;

    useEffect(() => {
        let cancelled = false;
        (async () => {
            if (!needed || !nftType || id === undefined || id === null) return;
            try {
                const marketplace = new ethers.Contract(
                    config.contractAddresses.v1.marketplace,
                    ["function platformFeePercentage() view returns (uint16)"],
                    defaultReadProvider
                );
                const nft = new ethers.Contract(
                    nftAddress,
                    [
                        "function royaltyInfo(uint256,uint256) view returns (address,uint256)",
                    ],
                    defaultReadProvider
                );
                const fee = await marketplace.platformFeePercentage();
                if (cancelled) return;
                const [receiver, quoted] = await nft.royaltyInfo(id, 10000);
                if (cancelled) return;
                setPlatformFeeBps(Number(fee));
                setRoyaltyBps(Number(quoted.toString()));
                setRoyaltyReceiver(receiver);
            } catch (e) {
                if (!cancelled) {
                    // Hide the preview rather than show a figure that may not
                    // match settlement.
                    setPlatformFeeBps(null);
                    setRoyaltyBps(null);
                }
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [needed, nftType, id, nftAddress]);

    // The price field's schema allows 18 decimal places for every token, but
    // the selected token decides how many survive parseUnits. The schema
    // cannot see the selection, so the check lives here, where it does.
    const priceDecimals = config.tokens[selectedPaymentToken]?.decimals;
    const priceTooPrecise =
        watchPrice !== undefined &&
        watchPrice !== null &&
        watchPrice !== "" &&
        exceedsTokenDecimals(watchPrice, selectedPaymentToken);

    const proceeds = (() => {
        if (platformFeeBps === null || royaltyBps === null) return null;
        if (!watchPrice || !watchAmount || errors.price || errors.amount)
            return null;
        try {
            const unit = parseTokenAmount(
                String(watchPrice),
                selectedPaymentToken
            );
            const total = unit.mul(ethers.BigNumber.from(String(watchAmount)));
            const remainder = total.sub(total.mul(platformFeeBps).div(10000));
            return settlementBreakdown({
                total,
                platformFeeBps,
                royaltyAmount: remainder.mul(royaltyBps).div(10000),
                royaltyReceiver,
            });
        } catch {
            return null;
        }
    })();

    const closeModal = (data) => {
        setIsOpen(false);
        if (data) {
            onClose(data.amount, data.paymentToken, data.price);
        }
    };

    const warningMessage = () => {
        let message = "";
        if (availableAmount == 0) {
            message +=
                'You don\'t have any "free" (not tied to listings) tokens. ';
        } else {
            message += `You only have ${availableAmount} "free" (not tied to listings) token${
                availableAmount == 1 ? "" : "s"
            }. `;
        }

        message += `Proceeding will use ${subtractAmounts(
            watchAmount,
            availableAmount
        )} token${
            subtractAmounts(watchAmount, availableAmount) == 1 ? "" : "s"
        } `;
        message +=
            "tied to existing listings, making some listings unfulfillable.";

        return message;
    };

    const handleTransaction = useTransactionHelper();
    const setStandardError = useSetRecoilState(standardErrorState);
    // true, false or "failed", and undefined until it has been read. Kept per
    // account, so one account's approval never counts for the next.
    const [approvals, setApprovals] = useState({});
    const approvalKey = `${nftAddress}:${walletAddress}`;
    const [progress, setProgress] = useRecoilState(approvalProgressState);
    const mined = progress[approvalKey] === "mined";
    const approval = mined || approvals[walletAddress];
    const [approvalRetries, setApprovalRetries] = useState(0);
    const [walletProvider] = useWalletProvider();

    const approveMarketplace = async () => {
        if (currentWalletProvider() !== walletProvider) return;
        if (!walletProvider) {
            setStandardError("No wallet provider.");
            return;
        }
        if (!id) {
            setStandardError("No id specified.");
            return;
        }
        if (approvalRequests[approvalKey]) return;
        const request = {};
        approvalRequests[approvalKey] = request;
        const isLatest = () => approvalRequests[approvalKey] === request;

        const nftContract = new ethers.Contract(
            nftAddress,
            nftABI,
            walletProvider
        );

        const contractWithSigner = nftContract.connect(
            walletProvider.getSigner()
        );
        const transactionFunction = async () =>
            await contractWithSigner.setApprovalForAll(
                marketplaceAddress,
                true,
                { from: walletAddress }
            );

        const update = (state) =>
            setProgress((current) => ({ ...current, [approvalKey]: state }));
        update("pending");
        const slow = setTimeout(() => {
            if (isLatest()) update("late");
        }, APPROVAL_WAIT_MS);
        const { success, error } = await handleTransaction(
            transactionFunction,
            "Approve Marketplace"
        );
        clearTimeout(slow);
        if (isLatest()) {
            delete approvalRequests[approvalKey];
            // A reverted approval carries its receipt.
            const unread = error?.transactionHash && !error.receipt;
            update(unread ? "late" : undefined);
        }

        if (success) {
            noteApproval();
            update("mined");
            setApprovals((current) => ({ ...current, [walletAddress]: true }));
            if (onUpdate) {
                onUpdate();
            }
        }
    };
    const noteApproval = () => {
        approvalsSeen[approvalKey] = (approvalsSeen[approvalKey] ?? 0) + 1;
        delete approvalRequests[approvalKey];
    };
    const checkApproval = async (isReplaced, quiet) => {
        if (!needed || !id || !walletAddress) return;

        const seenBefore = approvalsSeen[approvalKey];
        const isStale = () =>
            isReplaced() || approvalsSeen[approvalKey] !== seenBefore;

        const nftContract = new ethers.Contract(
            nftAddress,
            nftABI,
            readProvider
        );

        try {
            const approved = await withTimeout(
                nftContract.isApprovedForAll(walletAddress, marketplaceAddress)
            );
            if (isStale()) return;
            if (approved) noteApproval();
            setApprovals((current) => ({
                ...current,
                [walletAddress]: approved,
            }));
            setProgress((current) =>
                approved || current[approvalKey] === "mined"
                    ? { ...current, [approvalKey]: undefined }
                    : current
            );
        } catch (e) {
            if (quiet || isStale()) return;
            // An answer from before is still the best one there is.
            setApprovals((current) => ({
                ...current,
                [walletAddress]: current[walletAddress] ?? "failed",
            }));
            console.log(e);
            setStandardError(formatError(e));
        }
    };

    // Also on `readProvider`: the dialog can stay mounted while the page moves
    // its reads to the wallet, and the public RPC may still be out by then.
    useEffect(() => {
        let replaced = false;
        checkApproval(() => replaced);
        return () => {
            replaced = true;
        };
    }, [needed, id, walletAddress, readProvider, approvalRetries]);

    const pending = approval !== true && progress[approvalKey];
    useEffect(() => {
        if (!isOpen || pending !== "late") return undefined;
        let replaced = false;
        const check = () => checkApproval(() => replaced, true);
        check();
        const timer = setInterval(check, RECHECK_MS);
        return () => {
            replaced = true;
            clearInterval(timer);
        };
    }, [isOpen, pending, id, walletAddress, readProvider]);

    const retryApproval = () => {
        setApprovals((current) => ({ ...current, [walletAddress]: undefined }));
        setApprovalRetries((retries) => retries + 1);
    };

    const limit = minAmount(balance, availableAmount);
    // A draft survives account changes. The displayed balance alone can
    // belong to a previous refresh while the current one is incomplete.
    const mayApprove = limit != null && balance > 0;
    const warning =
        limit != null && watchAmount > limit && watchAmount <= balance
            ? warningMessage()
            : null;
    const listDisabled =
        limit == null ||
        (!isValid && isDirty) ||
        watchAmount == null ||
        watchAmount > balance ||
        priceTooPrecise;

    if (!isOpen) return <></>;

    const action =
        approval === undefined
            ? { label: "Checking your approval..." }
            : approval === "failed" || pending === "late"
            ? {
                  label: "Check again",
                  name: "Check again for marketplace approval",
                  onClick: retryApproval,
              }
            : pending
            ? { label: "Approving Marketplace..." }
            : !approval
            ? {
                  label: "Approve Marketplace",
                  onClick: mayApprove ? approveMarketplace : undefined,
              }
            : {
                  label: "List",
                  onClick: listDisabled ? undefined : handleSubmit(closeModal),
              };

    return (
        <ModalCard
            title="List NFT"
            onDismiss={() => closeModal(null, null, null)}
        >
            <section className="modal-card-body nft-quantity">
                <p>Balance: {balance?.toString()}</p>
                <AvailableBalance
                    balance={balance}
                    availableAmount={availableAmount}
                    retryListings={retryListings}
                />
                <ValidatedInput
                    label="Amount"
                    name="amount"
                    type="number"
                    step="1"
                    min="1"
                    errors={errors}
                    register={register}
                />
                {/* Wrapped rather than adjacent: a sibling label associates
                    with nothing, so the currency a seller is pricing in was
                    announced as an unnamed combo box. */}
                <label style={{ display: "block" }} htmlFor="listPaymentToken">
                    Payment Token:
                </label>
                <div className="select">
                    <select id="listPaymentToken" {...register("paymentToken")}>
                        {Object.entries(config.tokens).map(([key, value]) => (
                            <option key={key} value={key}>
                                {value.name}
                            </option>
                        ))}
                    </select>
                </div>
                {selectedPaymentTokenSymbol ? (
                    <BridgeShortcut
                        token={selectedPaymentTokenSymbol}
                        direction="into"
                        variant="quiet"
                    >
                        Buyers can bridge {selectedPaymentTokenSymbol} to
                        VinuChain
                    </BridgeShortcut>
                ) : (
                    <></>
                )}
                <ValidatedInput
                    label={`Price (${selectedPaymentTokenSymbol})`}
                    name="price"
                    type="number"
                    step="0.1"
                    min="0"
                    errors={errors}
                    register={register}
                />

                {proceeds ? (
                    <div
                        className="content is-small mt-2"
                        data-testid="listing-proceeds"
                    >
                        <p className="mb-1">
                            <strong>If it sells at this price</strong>
                        </p>
                        <ul className="mb-1">
                            <li>
                                Buyer pays:{" "}
                                {formatTokenAmount(
                                    proceeds.total.toString(),
                                    selectedPaymentToken
                                )}{" "}
                                {selectedPaymentTokenSymbol}
                            </li>
                            <li>
                                Platform fee ({bpsToPercent(platformFeeBps)}
                                %):{" "}
                                {formatTokenAmount(
                                    proceeds.platformFee.toString(),
                                    selectedPaymentToken
                                )}{" "}
                                {selectedPaymentTokenSymbol}
                            </li>
                            <li>
                                Creator royalty ({bpsToPercent(royaltyBps)}
                                %):{" "}
                                {formatTokenAmount(
                                    proceeds.creatorFee.toString(),
                                    selectedPaymentToken
                                )}{" "}
                                {selectedPaymentTokenSymbol}
                            </li>
                            <li>
                                <strong>
                                    You receive:{" "}
                                    {formatTokenAmount(
                                        proceeds.sellerProceeds.toString(),
                                        selectedPaymentToken
                                    )}{" "}
                                    {selectedPaymentTokenSymbol}
                                </strong>
                            </li>
                        </ul>
                    </div>
                ) : (
                    <></>
                )}

                {priceTooPrecise ? (
                    <p className="notification is-danger">
                        <b>Error</b>: {selectedPaymentTokenSymbol} prices must
                        have at most {priceDecimals} decimal places after the
                        decimal point.
                    </p>
                ) : (
                    <></>
                )}

                {warning ? (
                    <p className="notification is-warning">
                        <b>Warning</b>: {warning}
                    </p>
                ) : limit != null && watchAmount > limit ? (
                    <p className="notification is-danger">
                        <b>Error</b>: Cannot list more tokens than you own (
                        {balance?.toString()}).
                    </p>
                ) : (
                    <></>
                )}
                {approval === "failed" ? (
                    <p className="notification is-danger mt-4" role="alert">
                        <b>Error</b>: We couldn't check whether you have
                        approved the marketplace. Check your connection and try
                        again.
                    </p>
                ) : (
                    <></>
                )}
                {/* Gone during a check, so it is announced again after it. */}
                {pending === "late" && approval !== undefined ? (
                    <p className="notification is-warning mt-4" role="alert">
                        Your approval hasn't been confirmed yet. If your wallet
                        shows a request, answer it there. If it shows neither a
                        request nor a pending approval, reload this page.
                    </p>
                ) : (
                    <></>
                )}
            </section>
            <footer className="modal-card-foot">
                <ActionButton {...action} terms={[walletAddress, warning]} />
            </footer>
        </ModalCard>
    );
}
