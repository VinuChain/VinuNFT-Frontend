import React, { useEffect, useState } from "react";

/**
 * Says `text` to a screen reader only. The region is there, empty, before its
 * text is: many screen readers skip what a new region already holds.
 */
export default function SpokenStatus({ text }) {
    const [spoken, setSpoken] = useState("");
    useEffect(() => {
        const timer = setTimeout(() => setSpoken(text), 100);
        return () => clearTimeout(timer);
    }, [text]);

    return (
        <p className="is-sr-only" role="status">
            {spoken}
        </p>
    );
}
