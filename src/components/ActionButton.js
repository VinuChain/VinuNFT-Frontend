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
    const latestOffer = useRef(offer);
    latestOffer.current = offer;
    const ownRef = useRef(null);
    const button = buttonRef ?? ownRef;
    // The last press that has not clicked yet, as { offer, byKey } for a key
    // and { offer, on, x, y } for a pointer. `on` is whether it began on the
    // button, which was at `x`, `y` then.
    const pressed = useRef(null);

    // Every pointer press on the page counts. A browser can pick a tap's target
    // as the finger lifts, so a tap that began beside the button clicks it if
    // the button has moved there.
    useEffect(() => {
        const down = (event) => {
            // A key that is still held down has a click to come.
            if (event.button !== 0 || pressed.current?.byKey) return;
            const { x, y } = button.current.getBoundingClientRect();
            const on = button.current.contains(event.target);
            pressed.current = { offer: latestOffer.current, on, x, y };
        };
        const forget = (press) => {
            if (pressed.current === press && !press?.byKey)
                pressed.current = null;
        };
        const cancel = () => forget(pressed.current);
        // A drag or long press can end without a click. A tap's click can come
        // a moment after the finger lifts.
        const up = () => setTimeout(forget, 1000, pressed.current);
        window.addEventListener("pointerdown", down, true);
        window.addEventListener("pointercancel", cancel);
        window.addEventListener("pointerup", up);
        return () => {
            window.removeEventListener("pointerdown", down, true);
            window.removeEventListener("pointercancel", cancel);
            window.removeEventListener("pointerup", up);
        };
    }, []);

    // Whether a click may act: its press began on this very action, or beside
    // a button that has stayed where it was. Fingers are wide, and a browser
    // may give a near miss to the button.
    const accepts = (event) => {
        const press = pressed.current;
        pressed.current = null;
        // A pointer's click has a count in `detail`. Without one or a key, this
        // is a screen reader's, and no earlier press says anything about it.
        // Some screen readers do send a count, but no press.
        if (!press || (!press.byKey && event.detail === 0)) return true;
        if (press.offer !== offer) return false;
        if (press.byKey || press.on) return true;
        const { x, y } = button.current.getBoundingClientRect();
        return Math.abs(x - press.x) < 1 && Math.abs(y - press.y) < 1;
    };

    return (
        <button
            ref={button}
            type="button"
            className="button is-black"
            aria-label={name}
            aria-disabled={!onClick}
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
                if (accepts(event) && onClick) onClick(event);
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
