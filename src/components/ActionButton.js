import React, { useEffect, useRef } from "react";

// A modifier or layout can make the key type another kind of space.
const isSpace = (event) => event.key === " " || event.code === "Space";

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
    // The Space press being held and the last pointer press that has not clicked
    // yet. Each has the `offer` it began on. A pointer's also says whether that
    // was `on` the button, or on something that `covered` it, and where the
    // button was. Enter clicks as it goes down, so it needs none.
    const space = useRef(null);
    const pointer = useRef(null);

    // Every pointer press on the page counts. A browser can pick a tap's target
    // as the finger lifts, so a tap that began elsewhere clicks the button if
    // it has moved there, or if what covered it has gone.
    useEffect(() => {
        const down = (event) => {
            if (event.button !== 0) return;
            const { clientX, clientY, target } = event;
            const box = button.current.getBoundingClientRect();
            const on = button.current.contains(target);
            const covered =
                !on &&
                clientX >= box.left &&
                clientX <= box.right &&
                clientY >= box.top &&
                clientY <= box.bottom;
            const { x, y } = box;
            pointer.current = { offer: latestOffer.current, on, covered, x, y };
        };
        const cancel = () => (pointer.current = null);
        // A press can end without a click, and a tap's click can come a moment
        // after the finger lifts.
        const up = () => {
            const press = pointer.current;
            setTimeout(() => {
                if (pointer.current === press) pointer.current = null;
            }, 1000);
        };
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
        // A key's click has no count in `detail`. A screen reader's can have one
        // or not, but it has no press.
        if (event.detail === 0) {
            const held = space.current;
            space.current = null;
            return !held || held.offer === offer;
        }
        const press = pointer.current;
        pointer.current = null;
        if (!press) return true;
        if (press.offer !== offer || press.covered) return false;
        if (press.on) return true;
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
                space.current = null;
            }}
            onKeyDown={(event) => {
                if (event.key !== "Enter" && !isSpace(event)) return;
                // Held down, Enter clicks again and again.
                if (event.repeat) event.preventDefault();
                else space.current = isSpace(event) ? { offer } : null;
            }}
            onKeyUp={(event) => {
                if (!isSpace(event)) return;
                // Without a record, nothing says what the press began on, so
                // its click must not count. Firefox still clicks when the
                // window lost the focus in between.
                space.current ??= { offer: null };
                // The click comes right after this, and maybe the next press.
                const press = space.current;
                setTimeout(() => {
                    if (space.current === press) space.current = null;
                });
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
