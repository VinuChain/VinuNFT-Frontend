const onKey = (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const isNew = event.type === "keydown" && !event.repeat;
    if (!isNew) event.preventDefault();
    if (event.repeat) return;
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("keyup", onKey, true);
};

/**
 * Enter or Space that is still down when the focus moves would press the
 * control that gets it. Until it is let go, it does nothing.
 */
export default function ignoreHeldKey() {
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("keyup", onKey, true);
}
