/**
 * Swap which wallet the page is listening to.
 *
 * Detaches through the public listener API. Clearing a provider's private
 * `_events` map would miss any provider without one, and a wallet the user
 * switched away from could then still replace or disconnect the current one.
 */

let current = null;

/**
 * Remove the handlers attached on the last connect, then attach `handlers`
 * (an array of [event, handler] pairs) to `wallet` and remember them. A wallet
 * without the listener API still connects, but the page cannot follow it.
 */
export function replaceWalletSubscription(wallet, handlers) {
    if (current) {
        const { wallet: previous, handlers: previousHandlers } = current;
        if (typeof previous.removeListener === "function") {
            for (const [event, handler] of previousHandlers) {
                previous.removeListener(event, handler);
            }
        }
    }
    if (typeof wallet.on === "function") {
        for (const [event, handler] of handlers) {
            wallet.on(event, handler);
        }
    }
    current = { wallet, handlers };
}

/** Test seam: forget the remembered subscription. */
export function resetWalletSubscription() {
    current = null;
}
