import coverPage from "./coverPage";
import ignoreHeldKey from "./ignoreHeldKey";

/**
 * Web3Modal's wallet picker works only with a mouse or touch: it handles no
 * keys, and its options are plain boxes. This makes the open picker a dialog,
 * like useModalFocus does for the site's own. That hook can't be used here,
 * because Web3Modal draws the picker itself, outside the page.
 *
 * Call it once the picker is open, with the button that opened it. `close`
 * closes the picker. Call `leave` once it has closed, however that happened.
 */
export function enterWalletPicker(opener) {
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
        // The menu that holds the button may be closed, or the page gone.
        const target = [
            opener,
            document.querySelector(".vinunft-header__burger"),
            document.querySelector(".vinunft-header__home"),
        ].find((node) => node?.getClientRects().length > 0);
        target?.focus();
    };

    const leave = () => {
        document.removeEventListener("keydown", onKeyDown, true);
        uncoverPage();
        if (!isInWalletPrompt()) {
            ignoreHeldKey();
            returnFocus();
            return;
        }
        // Some prompts go away only after the wallet has answered.
        const changes = new MutationObserver(() => {
            if (isInWalletPrompt()) return;
            changes.disconnect();
            if (document.activeElement === document.body) returnFocus();
        });
        changes.observe(document.body, { childList: true, subtree: true });
    };

    return { close, leave };
}
