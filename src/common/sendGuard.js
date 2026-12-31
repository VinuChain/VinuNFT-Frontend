import { ethers } from "ethers";
import config from "../config";

const VINUCHAIN = config.networks.main.chainId;

/** An error raised before the wallet was asked to send anything. */
export const notSent = (message) =>
    Object.assign(new Error(message), { code: "NOT_SENT" });

const ask = async (send, method) => {
    try {
        return await send(method, []);
    } catch (e) {
        console.log(e);
        throw notSent(
            "Your wallet didn't say which network and account it is on, so nothing was sent. Try again."
        );
    }
};

const requireChain = async (send, chainId) => {
    if (Number(await ask(send, "eth_chainId")) !== chainId) {
        throw notSent(
            chainId === VINUCHAIN
                ? "Your wallet is on another network. Switch it to VinuChain and try again."
                : "Your wallet is on another network, so nothing was sent."
        );
    }
};

/**
 * Refuse to go on while the wallet is on another network, where these addresses
 * are not ours. Asked of the wallet each time, because it can switch without
 * telling the page.
 */
export const requireVinuChain = (provider) =>
    requireChain((method, params) => provider.send(method, params), VINUCHAIN);

/**
 * Makes `provider` check the wallet right before it asks it to send. Everything
 * the app sends goes through here, so no caller has to remember it.
 *
 * On another network our addresses belong to nobody or to someone else. A call
 * that carries VC still succeeds there, and the money is gone. So the wallet has
 * to be on VinuChain, or on the chain that the request names: only /bridge/ names
 * another one. The request then always names it, for the wallet to check as well.
 *
 * The account has to be the one the page shows. `rememberAccount` reads it when
 * the page takes this provider, and the page gets a new provider when the wallet
 * reports another account.
 */
export const guardSends = (provider) => {
    const send = provider.send.bind(provider);
    let account = null;

    const readAccounts = async () => {
        const accounts = await send("eth_accounts", []);
        account ??= accounts?.[0]?.toLowerCase() ?? null;
        return accounts;
    };

    const sendChecked = async ([request, ...rest]) => {
        const chainId = Number(request.chainId ?? VINUCHAIN);
        const [accounts] = await Promise.all([
            ask(readAccounts),
            requireChain(send, chainId),
        ]);
        const current = accounts?.[0]?.toLowerCase();
        if (current !== account || current !== request.from?.toLowerCase()) {
            throw notSent(
                "Your wallet is on another account, so nothing was sent. Switch back to the account you started with, or reload the page."
            );
        }
        return send("eth_sendTransaction", [
            { ...request, chainId: ethers.utils.hexValue(chainId) },
            ...rest,
        ]);
    };

    provider.send = (method, params) => {
        switch (method) {
            case "eth_accounts":
                return readAccounts();
            case "eth_sendTransaction":
                return sendChecked(params);
            default:
                return send(method, params);
        }
    };
    provider.rememberAccount = () => {
        account = null;
        // If this read fails, the page's own next one tells.
        readAccounts().catch((e) => console.log(e));
    };
    return provider;
};
