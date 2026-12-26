import React from "react";
import { useForm } from "react-hook-form";
import { joiResolver } from "@hookform/resolvers/joi";
import { positiveQuantity, subtractAmounts } from "../common/amounts";
import ValidatedInput from "./ValidatedInput";
import schemas from "../common/schemas";
import { AvailableBalance } from "./FulfillabilityInfo";
import ModalCard from "./ModalCard";

const defaultValues = {
    to: "",
    amount: 1,
};

export default function TransferModal({
    isOpen,
    setIsOpen,
    onClose,
    balance,
    availableAmount,
    retryListings,
}) {
    const {
        register,
        formState: { isDirty, isValid, errors },
        handleSubmit,
        watch,
    } = useForm({
        defaultValues,
        mode: "onChange",
        resolver: joiResolver(schemas.transfer),
    });
    const watchAmount = positiveQuantity(watch("amount"));

    const closeModal = (data) => {
        if (data) {
            onClose(data.to, data.amount);
        }
        setIsOpen(false);
    };

    if (!isOpen) return <></>;

    return (
        <ModalCard title="Gift NFT" onDismiss={() => closeModal(null, null)}>
            <section className="modal-card-body nft-quantity">
                <p>
                    A gift is final. Only the recipient can send these tokens
                    back.
                </p>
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
                <ValidatedInput
                    label="To"
                    name="to"
                    type="string"
                    errors={errors}
                    register={register}
                />
                {availableAmount != null &&
                watchAmount > availableAmount &&
                watchAmount <= balance ? (
                    <p className="notification is-warning">
                        <b>Warning</b>: You only have{" "}
                        {availableAmount?.toString()} "free" (not tied to
                        listings) token
                        {availableAmount == 1 ? "" : "s"}. Proceeding will use{" "}
                        {subtractAmounts(
                            watchAmount,
                            availableAmount
                        ).toString()}{" "}
                        token
                        {subtractAmounts(watchAmount, availableAmount) == 1
                            ? ""
                            : "s"}{" "}
                        tied to existing listings, making some listings
                        unfulfillable.
                    </p>
                ) : (
                    <></>
                )}
                {watchAmount > balance ? (
                    <p className="notification is-danger">
                        <b>Error</b>: Cannot gift more tokens than you own (
                        {balance?.toString()}).
                    </p>
                ) : (
                    <></>
                )}
            </section>
            <footer className="modal-card-foot">
                <button
                    className="button is-black"
                    disabled={
                        (!isValid && isDirty) ||
                        availableAmount == null ||
                        watchAmount == null ||
                        watchAmount > balance
                    }
                    onClick={handleSubmit(closeModal)}
                >
                    Gift
                </button>
            </footer>
        </ModalCard>
    );
}
