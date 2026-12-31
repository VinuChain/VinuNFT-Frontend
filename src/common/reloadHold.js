let held = false;

/**
 * Keeps the header from reloading the page when the wallet's network changes. Only
 * /bridge/ uses it, while it bridges: it asks for that change itself, and a reload
 * would lose the form or the transaction.
 */
export const holdReload = (value) => {
    held = value;
};

export const isReloadHeld = () => held;
