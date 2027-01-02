import { subtractAmounts } from "./amounts";

/** What listing `amount` does when only `availableAmount` tokens are free. */
export function listingWarning(amount, availableAmount) {
    let message = "";
    if (availableAmount == 0) {
        message += 'You don\'t have any "free" (not tied to listings) tokens. ';
    } else {
        message += `You only have ${availableAmount} "free" (not tied to listings) token${
            availableAmount == 1 ? "" : "s"
        }. `;
    }

    const over = subtractAmounts(amount, availableAmount);
    message += `Proceeding will use ${over} token${over == 1 ? "" : "s"} `;
    message += "tied to existing listings, making some listings unfulfillable.";

    return message;
}
