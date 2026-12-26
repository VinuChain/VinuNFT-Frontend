import React, { useState } from "react";
import { useForm } from "react-hook-form";
import { joiResolver } from "@hookform/resolvers/joi";
import { positiveQuantity, subtractAmounts } from "../common/amounts";
import schemas from "../common/schemas";
import config from "../config";
import { AvailableBalance } from "./FulfillabilityInfo";
import ModalCard from "./ModalCard";

const defaultValues = {
    amount: "",
    price: "",
};

export default function EditModal({
    isOpen,
    setIsOpen,
    onClose,
    balance,
    availableAmount,
    retryListings,
    oldAmount,
    oldPrice,
    paymentToken,
}) {
    // editListing compares both the old quantity and the balance as int256.
    const amountTooLarge = oldAmount >= 2n ** 255n || balance >= 2n ** 255n;
    const canEditAmount =
        balance != null && availableAmount != null && !amountTooLarge;
    const [editAmount, setAmountSelected] = useState(false);
    const [editPrice, setEditPrice] = useState(false);

    const {
        register,
        formState: { isDirty, isValid, errors },
        handleSubmit,
        watch,
    } = useForm({
        defaultValues,
        shouldUnregister: true,
        mode: "onChange",
        resolver: joiResolver(schemas.edit),
    });

    const watchAmount = positiveQuantity(watch("amount"));
    const watchPrice = watch("price");

    const closeModal = (data) => {
        if (data && editAmount && !canEditAmount) return;
        setIsOpen(false);
        if (data) {
            const amount = editAmount ? data.amount : null;
            const price = editPrice ? data.price : null;
            onClose(amount, price);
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

    const validCheckboxes = () =>
        (editAmount || editPrice) &&
        (!editAmount ||
            (canEditAmount && watchAmount != null && watchAmount <= balance)) &&
        (!editPrice || !!watchPrice);

    if (!isOpen) return <></>;

    return (
        <ModalCard
            title="Edit Listing"
            onDismiss={() => closeModal(null, null)}
        >
            <section className="modal-card-body nft-quantity">
                <p>
                    Current listing: {oldAmount?.toString()} for {oldPrice}{" "}
                    {config.tokens[paymentToken].symbol}
                </p>
                {balance != null && <p>Balance: {balance.toString()}</p>}
                <AvailableBalance
                    balance={balance}
                    availableAmount={availableAmount}
                    retryListings={retryListings}
                />
                <div className="is-divider" />
                <div className="field">
                    <label className="checkbox label">
                        <input
                            type="checkbox"
                            checked={editAmount}
                            disabled={!editAmount && !canEditAmount}
                            className="mr-1"
                            onChange={(e) =>
                                setAmountSelected(e.target.checked)
                            }
                        />
                        Edit Amount
                    </label>
                    {balance == null ? (
                        <p className="help">
                            Your balance is unavailable. You can still edit the
                            price.
                        </p>
                    ) : (
                        amountTooLarge && (
                            <p className="help">
                                The listed quantity or your balance exceeds the
                                contract’s limit for quantity edits. You can
                                still edit the price.
                            </p>
                        )
                    )}

                    {editAmount ? (
                        <div className="control">
                            <input
                                className={
                                    "input" +
                                    (errors.amount ? " is-danger" : "")
                                }
                                type="number"
                                min="1"
                                step="1"
                                placeholder={oldAmount}
                                {...register("amount")}
                            />
                            {errors.amount ? (
                                <p className="help is-danger">
                                    {errors.amount.message}
                                </p>
                            ) : (
                                <></>
                            )}
                        </div>
                    ) : (
                        <></>
                    )}
                </div>

                <div className="field">
                    <label className="checkbox label">
                        <input
                            type="checkbox"
                            checked={editPrice}
                            className="mr-1"
                            onChange={(e) => setEditPrice(e.target.checked)}
                        />
                        Edit Price
                    </label>

                    {editPrice ? (
                        <div className="control">
                            <input
                                className={
                                    "input" + (errors.price ? " is-danger" : "")
                                }
                                type="number"
                                min="0"
                                step="0.1"
                                placeholder={oldPrice}
                                {...register("price")}
                            />
                            {errors.price ? (
                                <p className="help is-danger">
                                    {errors.price.message}
                                </p>
                            ) : (
                                <></>
                            )}
                        </div>
                    ) : (
                        <></>
                    )}
                </div>

                {editAmount &&
                canEditAmount &&
                watchAmount > availableAmount ? (
                    watchAmount <= balance ? (
                        <p className="notification is-warning">
                            <b>Warning</b>: {warningMessage()}
                        </p>
                    ) : (
                        <p className="notification is-danger">
                            <b>Error</b>: Cannot list more tokens than you own (
                            {balance?.toString()}).
                        </p>
                    )
                ) : (
                    <></>
                )}
            </section>
            <footer className="modal-card-foot">
                <button
                    className="button is-black"
                    disabled={(!isValid && isDirty) || !validCheckboxes()}
                    onClick={handleSubmit(closeModal)}
                >
                    Edit
                </button>
            </footer>
        </ModalCard>
    );
}
