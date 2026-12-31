import { ethers } from "ethers";
import config from "../config";

const VINUCHAIN = config.networks.main.chainId;

/** An error raised before the wallet was asked to send anything. */
export const notSent = (message, moved) =>
    Object.assign(new Error(message), { code: "NOT_SENT", moved });

const NO_ANSWER =
    "Your wallet didn't say which network and account it is on, so nothing was sent. Try again.";

export const OTHER_ACCOUNT =
    "Your wallet is on another account, so nothing was sent. Switch back to the account you started with, or reload the page.";

const isSame = (a, b) => a?.toLowerCase() === b?.toLowerCase();

/**
 * Refuse to go on unless the wallet is on VinuChain, on the account that the
 * page shows, and still the page's wallet. Asked of the wallet each time,
 * because it can switch without telling the page.
 */
export const requireVinuChain = (provider) => provider.checkWallet(VINUCHAIN);

/**
 * Makes `provider` check the wallet right before it asks it to send. Everything
 * the app sends goes through here, so no caller has to remember it.
 *
 * On another network our addresses belong to nobody or to someone else. A call
 * that carries VC still succeeds there, and the money is gone. So the wallet has
 * to be on VinuChain, or on the chain that the request names: only /bridge/ names
 * another one. The request then always names it, for the wallet to check as well.
 *
 * `page` is what the page knows of this wallet: `isCurrent` says whether it still
 * uses it, and `shownAccount` gives the account that it shows now. `account` is
 * the one that the provider keeps to: the one it was made for, or else the first
 * it read. So what the page shows, estimates and sends is always about the same
 * one. The page makes a new provider when the wallet reports another account.
 */
export const guardSends = (provider, page) => {
    const send = provider.send.bind(provider);

    const readAccount = async () => {
        const [account] = (await send("eth_accounts", [])) ?? [];
        page.account ??= account ?? null;
        return account;
    };

    provider.page = page;
    provider.checkWallet = async (chainId) => {
        let account;
        let current;
        try {
            // The network last, so a wallet that moves in between is noticed.
            account = await readAccount();
            current = await send("eth_chainId", []);
        } catch (e) {
            console.log(e);
        }
        if (current == null) throw notSent(NO_ANSWER);
        if (!page.isCurrent()) {
            throw notSent(
                "This page no longer uses that wallet, so nothing was sent. Try again."
            );
        }
        if (Number(current) !== chainId) {
            throw notSent(
                chainId === VINUCHAIN
                    ? "Your wallet is on another network, so nothing was sent. Switch it to VinuChain and try again."
                    : "Your wallet is on another network, so nothing was sent.",
                "network"
            );
        }
        if (!account) {
            throw notSent(
                "Your wallet didn't share an account, so nothing was sent. Unlock it and try again."
            );
        }
        // The wallet may still answer with an account that it said it has left.
        const shown = page.shownAccount() ?? page.account;
        if (!isSame(account, page.account) || !isSame(shown, page.account)) {
            throw notSent(OTHER_ACCOUNT, "account");
        }
        // ethers keeps to the first network it saw. The page reloads when a
        // wallet reports a new one, and this wallet did not.
        if (provider.network && provider.network.chainId !== chainId) {
            throw notSent(
                "Your wallet changed its network after you connected it, so nothing was sent. Reload the page and connect it again."
            );
        }
    };

    const sendChecked = async ([request, ...rest]) => {
        const chainId = Number(request.chainId ?? VINUCHAIN);
        await provider.checkWallet(chainId);
        if (!isSame(request.from, page.account)) {
            throw notSent(OTHER_ACCOUNT, "account");
        }
        return send("eth_sendTransaction", [
            { ...request, chainId: ethers.utils.hexValue(chainId) },
            ...rest,
        ]);
    };

    provider.send = async (method, params) => {
        switch (method) {
            case "eth_accounts":
                return (await readAccount()) ? [page.account] : [];
            case "eth_sendTransaction":
                return sendChecked(params);
            default:
                return send(method, params);
        }
    };
    return provider;
};
