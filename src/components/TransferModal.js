import React from "react";
import { useSchemaForm } from "../common/useFormSchema";
import { positiveQuantity, subtractAmounts } from "../common/amounts";
import ValidatedInput from "./ValidatedInput";
import { AvailableBalance } from "./FulfillabilityInfo";
import ModalCard from "./ModalCard";
import SpokenStatus from "./SpokenStatus";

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
        schemaReady,
        schemaNotice,
        schemaStatus,
    } = useSchemaForm("transfer", isOpen, {
        defaultValues,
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
                    Gift
                </button>
            </footer>
        </ModalCard>
    );
}
