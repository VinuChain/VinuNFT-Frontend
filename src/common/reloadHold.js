let held = false;

/**
 * Keeps the header from reloading the page when the wallet's network changes. Only
 * /bridge/ uses it, while it sends or waits: a reload would lose the transaction.
 */
export const holdReload = (value) => {
    held = value;
};

export const isReloadHeld = () => held;
