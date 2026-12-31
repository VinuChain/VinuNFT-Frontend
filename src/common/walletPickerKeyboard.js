import coverPage from "./coverPage";

/**
 * Web3Modal's wallet picker works only with a mouse or touch: it handles no
 * keys, and its options are plain boxes. This makes the open picker a dialog,
 * like useModalFocus does for the site's own. That hook can't be used here,
 * because Web3Modal draws the picker itself, outside the page.
 */

const isShown = (node) => node?.getClientRects().length > 0;

/** Focus the header's menu button, or its home link on a wide screen. */
export function focusHeader() {
    [".vinunft-header__burger", ".vinunft-header__home"]
        .map((selector) => document.querySelector(selector))
        .find(isShown)
        ?.focus();
}

/**
 * Call it once the picker is open. `opener` is the button that opened it.
 * Returns the function to call once the picker has closed.
 */
export function enterWalletPicker(opener) {
    const picker = document.getElementById("WEB3_CONNECT_MODAL_ID");
    const card = picker.querySelector(".web3modal-modal-card");
    const options = [...picker.querySelectorAll(".web3modal-provider-wrapper")];
    const dismiss = () =>
        picker.querySelector(".web3modal-modal-hitbox").click();

    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-label", "Choose a wallet");
    for (const option of options) {
        option.setAttribute("role", "button");
        option.tabIndex = 0;
        // Its text already names the wallet.
        option.querySelector("img").alt = "";
    }

    const close = document.createElement("button");
    close.type = "button";
    close.className = "wallet-picker__close";
    close.textContent = "Close";
    // Safari skips buttons on Tab unless they have a tabindex.
    close.tabIndex = 0;
    close.addEventListener("click", dismiss);
    card.append(close);

    const controls = [...options, close];
    controls[0].focus();
    // Toasts are beside the page, not in it.
    const uncoverPage = coverPage(document.querySelector(".Toastify"));

    // The wallet may now show a prompt of its own on the page.
    let asked = false;
    for (const option of options) {
        option.addEventListener("click", () => {
            asked = true;
            card.removeAttribute("aria-modal");
        });
    }

    // Beside the page and the picker. A page that has just been gone back to
    // takes the focus too.
    const page = document.getElementById("___gatsby");
    const isInWalletPrompt = () => {
        const { activeElement, body } = document;
        return (
            activeElement !== body &&
            !picker.contains(activeElement) &&
            !page.contains(activeElement)
        );
    };

    let isKeyDown = false;
    let hasLeft = false;

    const onKey = (event) => {
        const { type, key, shiftKey, repeat } = event;
        isKeyDown = type === "keydown";

        // The key that closed the picker would press the button that has the
        // focus now.
        if (hasLeft) {
            if (!isKeyDown || repeat) event.preventDefault();
            if (!repeat) stopListening();
            return;
        }

        if (!isKeyDown || isInWalletPrompt()) return;

        const focused = document.activeElement;
        const at = controls.indexOf(focused);
        if (key === "Escape") {
            event.preventDefault();
            dismiss();
        } else if (key === "Tab" && !asked) {
            event.preventDefault();
            // From outside the controls (-1), Shift+Tab goes to the last one.
            const next = shiftKey ? (at < 0 ? -1 : at - 1) : at + 1;
            (controls.at(next) ?? controls[0]).focus();
        } else if (key === "Enter" || key === " ") {
            // The key that opened the picker can still be down.
            if (repeat) event.preventDefault();
            else if (options.includes(focused)) {
                event.preventDefault();
                focused.click();
            }
        }
    };
    const stopListening = () => {
        document.removeEventListener("keydown", onKey, true);
        document.removeEventListener("keyup", onKey, true);
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("keyup", onKey, true);

    return () => {
        hasLeft = true;
        if (!isKeyDown) stopListening();
        uncoverPage();

        if (isInWalletPrompt()) return;
        if (isShown(opener)) opener.focus();
        else focusHeader();
    };
}
