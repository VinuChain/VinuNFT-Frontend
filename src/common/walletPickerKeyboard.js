/**
 * Web3Modal's wallet picker works only with a mouse or touch: it handles no
 * keys, and its options are plain boxes. This makes the open picker a dialog:
 * the focus moves into it and stays there, Enter and Space choose, Escape
 * closes, and the focus goes back afterwards.
 *
 * All of it works from the outside, by pressing what a mouse would press.
 */

let leaveLast;

const isShown = (node) => node?.getClientRects().length > 0;

/**
 * Call it once the picker is open. `opener` is the button that opened it.
 * Returns the function to call once the picker has closed.
 */
export function enterWalletPicker(opener) {
    leaveLast?.();

    const picker = document.getElementById("WEB3_CONNECT_MODAL_ID");
    const options = [...picker.querySelectorAll(".web3modal-provider-wrapper")];
    const card = picker.querySelector(".web3modal-modal-card");
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-label", "Choose a wallet");
    for (const option of options) {
        option.setAttribute("role", "button");
        option.tabIndex = 0;
        // Its text already names the wallet.
        option.querySelector("img")?.setAttribute("alt", "");
    }

    // Safari does not focus a clicked button.
    const active = document.activeElement;
    const cameFrom = active === document.body ? opener : active;

    // Only the page: a wallet can show its own prompt beside it.
    const page = document.getElementById("___gatsby");
    page.inert = true;

    // The picker fades in, and takes the focus only once it is visible.
    let frame;
    const moveIn = () => {
        options[0].focus();
        if (document.activeElement !== options[0]) {
            frame = requestAnimationFrame(moveIn);
        }
    };
    moveIn();

    const onKeyDown = (event) => {
        const { key, shiftKey, repeat } = event;
        const focused = document.activeElement;
        // In a wallet's own prompt.
        if (focused !== document.body && !picker.contains(focused)) return;

        const at = options.indexOf(focused);
        if (key === "Escape") {
            event.preventDefault();
            picker.querySelector(".web3modal-modal-hitbox").click();
        } else if (key === "Tab") {
            event.preventDefault();
            // From outside the options (-1), Shift+Tab goes to the last one.
            const next = shiftKey ? (at < 0 ? -1 : at - 1) : at + 1;
            (options.at(next) ?? options[0]).focus();
        } else if ((key === "Enter" || key === " ") && at >= 0) {
            event.preventDefault();
            // The key that opened the picker can still be down.
            if (!repeat) focused.click();
        }
    };
    document.addEventListener("keydown", onKeyDown, true);

    const leave = () => {
        if (leaveLast !== leave) return;
        leaveLast = null;
        cancelAnimationFrame(frame);
        document.removeEventListener("keydown", onKeyDown, true);
        page.inert = false;

        const focused = document.activeElement;
        if (focused !== document.body && !picker.contains(focused)) return;
        // The window can have changed size, or the page.
        [
            cameFrom,
            opener,
            document.querySelector(".vinunft-header__burger"),
            document.querySelector(".vinunft-header__home"),
        ]
            .find(isShown)
            ?.focus();
    };
    leaveLast = leave;
    return leave;
}
