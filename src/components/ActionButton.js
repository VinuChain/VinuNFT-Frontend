import React, { useEffect, useRef } from "react";

/**
 * The main button of a dialog. Without `onClick` it only shows its label. It is
 * not `disabled` then: it can have the focus, and a disabled button drops it.
 *
 * What the button does can change under a finger, key or mouse button that is
 * held down. So a press acts only if it began on the action it ends on. An
 * action is its `label` and `terms`: whatever else the visitor agrees to, such
 * as the account, the price and any warning. Keep one button mounted while
 * these change. A new one would not know where the press began.
 *
 * `name` is for a screen reader, where the label alone does not say enough.
 */
export default function ActionButton({
    label,
    terms,
    name,
    onClick,
    buttonRef,
}) {
    const offer = onClick ? JSON.stringify([label, terms]) : "";
    // The last press that has not clicked yet, as { offer, byKey }.
    const pressed = useRef(null);
    // Whether a pointer went down anywhere and has not clicked yet. A browser
    // can pick a tap's target as the finger lifts, so a tap that began beside
    // the button clicks it if the button has moved there.
    const pointerDown = useRef(false);
    useEffect(() => {
        const down = () => (pointerDown.current = true);
        const over = () => (pointerDown.current = false);
        window.addEventListener("pointerdown", down, true);
        window.addEventListener("pointercancel", over);
        window.addEventListener("click", over);
        return () => {
            window.removeEventListener("pointerdown", down, true);
            window.removeEventListener("pointercancel", over);
            window.removeEventListener("click", over);
        };
    }, []);

    return (
        <button
            ref={buttonRef}
            type="button"
            className="button is-black"
            aria-label={name}
            aria-disabled={!onClick}
            onPointerDown={() => {
                pressed.current = { offer };
            }}
            onPointerCancel={() => {
                pressed.current = null;
            }}
            onBlur={() => {
                // Only a key: WebKit drops the focus as the mouse goes down.
                if (pressed.current?.byKey) pressed.current = null;
            }}
            onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                // Held down, Enter clicks again and again.
                if (event.repeat) event.preventDefault();
                else pressed.current = { offer, byKey: true };
            }}
            onClick={(event) => {
                const press = pressed.current;
                pressed.current = null;
                if (event.detail > 0 && !press && pointerDown.current) return;
                // A pointer's click has a count in `detail`. Without one or a
                // key, this is a screen reader's, and an older press that was
                // dragged off the button says nothing about it.
                const began =
                    press && (press.byKey || event.detail > 0)
                        ? press.offer
                        : offer;
                if (onClick && began === offer) onClick(event);
            }}
            style={{
                height: "auto",
                whiteSpace: "normal",
                ...(!onClick && { opacity: 0.5, cursor: "not-allowed" }),
            }}
        >
            {label}
        </button>
    );
}
