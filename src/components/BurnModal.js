import React from "react";
import { useSchemaForm } from "../common/useFormSchema";
import { positiveQuantity, subtractAmounts } from "../common/amounts";
import ValidatedInput from "./ValidatedInput";
import { AvailableBalance } from "./FulfillabilityInfo";
import ModalCard from "./ModalCard";
import SpokenStatus from "./SpokenStatus";

const defaultValues = {
    amount: 1,
};

export default function BurnModal({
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
        schemaReady,
        schemaNotice,
        schemaStatus,
    } = useSchemaForm("burn", isOpen, {
        defaultValues,
    });
    const watchAmount = positiveQuantity(watch("amount"));

    const closeModal = (data) => {
        if (data) {
            onClose(data.amount);
        }
        setIsOpen(false);
    };

    if (!isOpen) return <></>;

    return (
        <ModalCard title="Burn NFT" onDismiss={() => closeModal(null, null)}>
            <section className="modal-card-body nft-quantity">
                <p>
                    Burning destroys these tokens permanently. They cannot be
                    recovered and the supply drops by the amount you burn.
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
                        <b>Error</b>: Cannot burn more tokens than you own (
                        {balance?.toString()}).
                    </p>
                ) : (
                    <></>
                )}
                <SpokenStatus text={schemaStatus} />
                {schemaNotice}
            </section>
            <footer className="modal-card-foot">
                <button
                    className="button is-black"
                    disabled={
                        !schemaReady ||
                        (!isValid && isDirty) ||
                        availableAmount == null ||
                        watchAmount == null ||
                        watchAmount > balance
                    }
                    onClick={handleSubmit(closeModal)}
                >
                    Burn
                </button>
            </footer>
        </ModalCard>
    );
}
