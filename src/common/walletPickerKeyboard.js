import coverPage from "./coverPage";
import ignoreHeldKey from "./ignoreHeldKey";
import { focusInPlace } from "./returnFocus";

/**
 * Web3Modal's wallet picker works only with a mouse or touch: it handles no
 * keys, and its options are plain boxes. This makes the open picker a dialog,
 * like useModalFocus does for the site's own. That hook can't be used here,
 * because Web3Modal draws the picker itself, outside the page.
 *
 * Call it once the picker is open, with the button that opened it and a ref to
 * what gets the focus if that button goes away. Call `leavePage` when the page
 * changes, and `leave` once the picker has closed, however that happened.
 */
export function enterWalletPicker(opener, focusAfter) {
    const picker = document.getElementById("WEB3_CONNECT_MODAL_ID");
    const card = picker.querySelector(".web3modal-modal-card");
    const options = [...picker.querySelectorAll(".web3modal-provider-wrapper")];
    const close = () => picker.querySelector(".web3modal-modal-hitbox").click();

    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-label", "Choose a wallet");
    for (const option of options) {
        option.setAttribute("role", "button");
        option.tabIndex = 0;
        // Its text already names the wallet.
        option.querySelector("img").alt = "";
    }

    const closeButton = document.createElement("button");
    closeButton.type = "button";
    closeButton.className = "wallet-picker__close";
    closeButton.textContent = "Close";
    // Safari skips buttons on Tab unless they have a tabindex.
    closeButton.tabIndex = 0;
    closeButton.addEventListener("click", close);
    card.append(closeButton);

    // The picker opens under the pointer, where a double click on the button
    // that opened it would close it or choose a wallet.
    picker.addEventListener(
        "click",
        (event) => {
            if (event.detail > 1) event.stopPropagation();
        },
        true
    );

    const controls = [...options, closeButton];
    controls[0].focus();
    // Starting from the toasts covers everything around them: the whole page.
    const uncoverPage = coverPage(document.querySelector(".Toastify"));

    // The wallet may now show a prompt of its own on the page.
    let asked = false;
    for (const option of options) {
        option.addEventListener("click", () => {
            asked = true;
            card.removeAttribute("aria-modal");
        });
    }

    // A wallet's prompt is outside both the picker and the page.
    const page = document.getElementById("___gatsby");
    const isInWalletPrompt = () => {
        const { activeElement, body } = document;
        return (
            activeElement !== body &&
            !picker.contains(activeElement) &&
            !page.contains(activeElement)
        );
    };

    const onKeyDown = (event) => {
        if (isInWalletPrompt()) return;
        const { key, shiftKey, repeat } = event;
        const focused = document.activeElement;
        const at = controls.indexOf(focused);
        if (key === "Escape") {
            event.preventDefault();
            close();
        } else if (key === "Tab" && !asked) {
            event.preventDefault();
            // From outside the controls (-1), Shift+Tab goes to the last one.
            const to = shiftKey ? (at < 0 ? -1 : at - 1) : at + 1;
            const next = controls.at(to) ?? controls[0];
            next.focus();
            // Firefox leaves it partly under the Close button.
            next.scrollIntoView({ block: "nearest" });
        } else if (
            (key === "Enter" || key === " ") &&
            options.includes(focused)
        ) {
            event.preventDefault();
            // The key that opened the picker can still be down.
            if (!repeat) focused.click();
        }
    };
    document.addEventListener("keydown", onKeyDown, true);

    const returnFocus = () => {
        ignoreHeldKey();
        const isShown = (node) => node?.getClientRects().length > 0;
        if (isShown(opener)) opener.focus();
        else if (focusAfter?.current) focusInPlace(focusAfter.current);
        // The menu that holds the button is closed, or the page is gone.
        else {
            [".vinunft-header__burger", ".vinunft-header__home"]
                .map((selector) => document.querySelector(selector))
                .find(isShown)
                ?.focus();
        }
    };

    return {
        leavePage() {
            // A wallet that was asked can still answer on the next page.
            if (!asked) close();
        },
        leave() {
            document.removeEventListener("keydown", onKeyDown, true);
            uncoverPage();
            if (!isInWalletPrompt()) {
                returnFocus();
                return;
            }
            // Some prompts go away only after the wallet has answered.
            const timer = setInterval(() => {
                if (isInWalletPrompt()) return;
                clearInterval(timer);
                if (document.activeElement === document.body) returnFocus();
            }, 100);
        },
    };
}
