import React, { useState } from "react";
import { useSchemaForm } from "../common/useFormSchema";
import { positiveQuantity } from "../common/amounts";
import { listingWarning } from "../common/listingWarning";
import config from "../config";
import { exceedsTokenDecimals } from "../common/utils";
import ActionButton from "./ActionButton";
import { AvailableBalance } from "./FulfillabilityInfo";
import ModalCard from "./ModalCard";
import SpokenStatus from "./SpokenStatus";
import { useReturnFocus } from "../common/returnFocus";

const defaultValues = {
    amount: "",
    price: "",
};

export default function EditModal({
    onDismiss,
    onSubmit,
    checkError,
    removed,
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
    const [confirmedAmount, setConfirmedAmount] = useState(oldAmount);
    const changed = confirmedAmount !== oldAmount;
    const submitButton = React.useRef(null);
    const confirmButton = useReturnFocus();

    const {
        register,
        formState: { isDirty, isValid, isSubmitting, errors },
        handleSubmit,
        watch,
        schemaReady,
        schemaNotice,
        schemaStatus,
    } = useSchemaForm("edit", true, {
        defaultValues,
        shouldUnregister: true,
    });

    const watchAmount = positiveQuantity(watch("amount"));
    const watchPrice = watch("price");
    // The schema allows 18 decimal places for every token. The listing's token
    // decides how many survive parseUnits, as in ListModal.
    const priceTooPrecise =
        editPrice && exceedsTokenDecimals(watchPrice ?? "", paymentToken);

    const submit = (data) => {
        if (removed || changed || (editAmount && !canEditAmount)) return;
        return onSubmit(
            editAmount ? data.amount : null,
            editPrice ? data.price : null
        );
    };

    const validCheckboxes = () =>
        (editAmount || editPrice) &&
        (!editAmount ||
            (canEditAmount && watchAmount != null && watchAmount <= balance)) &&
        (!editPrice || !!watchPrice);

    const overAvailable =
        editAmount && canEditAmount && watchAmount > availableAmount;
    const warning =
        overAvailable && watchAmount <= balance
            ? listingWarning(watchAmount, availableAmount)
            : null;

    const disabled =
        removed ||
        changed ||
        isSubmitting ||
        !schemaReady ||
        priceTooPrecise ||
        (!isValid && isDirty) ||
        !validCheckboxes();

    return (
        <ModalCard title="Edit Listing" onDismiss={onDismiss}>
            <section className="modal-card-body nft-quantity">
                <p>
                    {removed ? "Previous listing" : "Current listing"}:{" "}
                    {oldAmount?.toString()} for {oldPrice}{" "}
                    {config.tokens[paymentToken].symbol}
                </p>
                {removed && (
                    <p role="alert" className="notification is-warning">
                        This listing is no longer available. Your draft has not
                        been sent.
                    </p>
                )}
                {!removed && changed && (
                    <div className="notification is-warning">
                        <p role="alert">
                            The listed amount changed from{" "}
                            {confirmedAmount.toString()} to{" "}
                            {oldAmount.toString()}. Review your edit before
                            continuing.
                        </p>
                        <button
                            ref={confirmButton}
                            type="button"
                            className="button is-small"
                            onClick={() => {
                                setConfirmedAmount(oldAmount);
                                submitButton.current.focus();
                            }}
                        >
                            Confirm current amount
                        </button>
                    </div>
                )}
                {!removed && checkError && (
                    <p role="alert" className="notification is-danger">
                        {checkError}
                    </p>
                )}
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
                            disabled={
                                isSubmitting || (!editAmount && !canEditAmount)
                            }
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
                                readOnly={isSubmitting}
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
                            disabled={isSubmitting}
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
                                readOnly={isSubmitting}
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

                {priceTooPrecise ? (
                    <p className="notification is-danger">
                        <b>Error</b>: {config.tokens[paymentToken].symbol}{" "}
                        prices must have at most{" "}
                        {config.tokens[paymentToken].decimals} decimal places
                        after the decimal point.
                    </p>
                ) : (
                    <></>
                )}

                {warning ? (
                    <p className="notification is-warning">
                        <b>Warning</b>: {warning}
                    </p>
                ) : overAvailable ? (
                    <p className="notification is-danger">
                        <b>Error</b>: Cannot list more tokens than you own (
                        {balance?.toString()}).
                    </p>
                ) : (
                    <></>
                )}
                <SpokenStatus text={schemaStatus} />
                {schemaNotice}
            </section>
            <footer className="modal-card-foot">
                <ActionButton
                    label="Edit"
                    terms={[oldAmount?.toString(), oldPrice, warning]}
                    buttonRef={submitButton}
                    onClick={disabled ? undefined : handleSubmit(submit)}
                />
            </footer>
        </ModalCard>
    );
}
