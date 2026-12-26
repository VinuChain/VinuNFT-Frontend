import React from "react";
import SpokenStatus from "./SpokenStatus";
import ReactTooltip from "react-tooltip";
import { addAmounts } from "../common/amounts";

export function ListingStatus({ retryListings }) {
    const [retried, setRetried] = React.useState(false);
    const button = React.useRef(null);
    // React detaches the ref before removing the focused button. Leave
    // focus alone if the visitor has already moved to another control.
    const setButton = React.useCallback((node) => {
        const previous = button.current;
        if (!node && previous && previous === document.activeElement) {
            previous.closest('[role="dialog"], [role="region"]')?.focus();
        }
        button.current = node;
    }, []);

    const checkAgain = () => {
        setRetried(true);
        retryListings.run();
    };

    const message = retryListings?.message ?? "Loading listings…";
    return (
        <div>
            <SpokenStatus text={message} />
            <span aria-hidden="true">{message}</span>{" "}
            {(retryListings || retried) && (
                <button
                    ref={setButton}
                    aria-label="Check again for listings and balance"
                    type="button"
                    className="button is-small"
                    aria-disabled={!retryListings}
                    onClick={retryListings ? checkAgain : undefined}
                >
                    Check again
                </button>
            )}
        </div>
    );
}

export function AvailableBalance({ balance, availableAmount, retryListings }) {
    if (availableAmount == null) {
        return <ListingStatus retryListings={retryListings} />;
    }
    if (balance == availableAmount) return null;
    return <p>Available (not listed) balance: {availableAmount.toString()}</p>;
}

export default function FulfillabilityInfo({ group }) {
    const totalListedAmount = (group) =>
        group.listings.reduce(
            (acc, listing) => addAmounts(acc, listing.amount),
            0
        );

    return (
        <div>
            {group.sellerBalance !== undefined &&
            group.sellerBalance !== null &&
            group.sellerBalance < totalListedAmount(group) ? (
                group.sellerBalance == 0 ? (
                    <span
                        className="tag is-danger"
                        data-tip="The listing is active but the seller doesn't have any token to sell."
                        data-effect="solid"
                        data-place="bottom"
                    >
                        Unfulfillable
                    </span>
                ) : (
                    <span
                        className="tag is-warning nft-quantity"
                        data-tip="The listing is active but the seller doesn't have enough tokens to sell."
                        data-effect="solid"
                        data-place="bottom"
                    >
                        Partially fulfillable ({group.sellerBalance.toString()}{" "}
                        available)
                    </span>
                )
            ) : null}
            <ReactTooltip />
        </div>
    );
}
