import React from "react";
import ReactTooltip from "react-tooltip";
import { addAmounts } from "../common/amounts";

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
