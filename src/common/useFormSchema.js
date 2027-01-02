import React, { useCallback, useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { joiResolver } from "@hookform/resolvers/joi";
import { useReturnFocus } from "./returnFocus";

/*
 * The dialogs' form schemas need a validation library that no page needs in
 * order to be read, so it is fetched when a dialog is opened.
 */

let schemas;
let request;

function loadSchemas() {
    request ??= import("./schemas").then(
        (module) => {
            schemas = module.default;
        },
        (error) => {
            request = undefined;
            throw error;
        }
    );
    return request;
}

/**
 * `useForm` for one of the dialogs' forms. `name` is the form's schema in
 * schemas.js. The caller must keep its submit button off until `schemaReady`,
 * show `schemaNotice` and say `schemaStatus` in a status region, which is
 * there before it has text.
 */
export function useSchemaForm(name, isOpen, options) {
    const [status, setStatus] = useState(schemas ? "ready" : "loading");
    const [attempt, setAttempt] = useState(0);
    // Whether this opening of the dialog had to wait for the schema.
    const waited = useRef(false);

    // Never fetches: only the effect below does, so what the dialog says and
    // what it checks cannot differ. Until then nothing passes.
    const resolver = useCallback(
        async (values, context, resolverOptions) => {
            if (!schemas) {
                return { values: {}, errors: { schema: { type: "load" } } };
            }
            return joiResolver(schemas[name])(values, context, resolverOptions);
        },
        [name]
    );

    const form = useForm({ ...options, mode: "onChange", resolver });

    useEffect(() => {
        if (!isOpen) {
            waited.current = false;
            // Or a dialog opened again would first show the old failure.
            if (status === "failed") setStatus("loading");
            return undefined;
        }
        if (status === "ready") return undefined;
        let replaced = false;
        waited.current = true;
        setStatus("loading");
        loadSchemas().then(
            () => !replaced && setStatus("ready"),
            (error) => {
                console.log(error);
                if (!replaced) setStatus("failed");
            }
        );
        return () => {
            replaced = true;
        };
    }, [isOpen, attempt]);

    // What was typed while the schema was out has not been checked yet.
    const { isDirty, dirtyFields } = form.formState;
    useEffect(() => {
        if (status === "ready" && isDirty) {
            form.trigger(Object.keys(dirtyFields));
        }
    }, [status]);

    const retryButton = useReturnFocus();
    const schemaNotice =
        status === "failed" ? (
            <div className="notification is-danger mt-4" role="alert">
                <p className="mb-2">
                    <b>Error</b>: We couldn't load this form. Check your
                    connection and try again. If that doesn't help, reload the
                    page.
                </p>
                <button
                    ref={retryButton}
                    type="button"
                    className="button is-small"
                    onClick={() => setAttempt((count) => count + 1)}
                >
                    Try again
                </button>
            </div>
        ) : status === "loading" ? (
            <p className="help">Loading the form...</p>
        ) : null;

    // Worded unlike the line on screen, which is also read in its place.
    const schemaStatus =
        status === "loading"
            ? "The form is loading."
            : status === "ready" && waited.current
            ? "The form is ready."
            : "";

    return {
        ...form,
        schemaReady: status === "ready",
        schemaNotice,
        schemaStatus,
    };
}
