import React, { useEffect, useRef } from "react";
import Web3Modal from "web3modal";
import {
    createWalletProvider,
    currentWalletProvider,
    restoreDefaultReadProvider,
    useReadProvider,
    useWalletProvider,
} from "../common/provider";
import config from "../config";
import ethProvider from "eth-provider";
import { useRecoilState } from "recoil";
import { formatError, standardErrorState } from "../common/error";
import { safePalProviderOptions } from "../common/safepal";
import { useReturnFocus } from "../common/returnFocus";
import { enterWalletPicker } from "../common/walletPickerKeyboard";
import { replaceWalletSubscription } from "../common/walletSubscription";
import {
    isSameWallet,
    pickerResultApplies,
    requestAccountPicker,
} from "../common/accountPicker";

/**
 * Where the page drops the button once a wallet is connected, `focusAfter` is a
 * ref to what gets its focus.
 */
export default function WalletButton({ focusAfter }) {
    const [, setReadProvider] = useReadProvider();
    const [walletProvider, setWalletProvider] = useWalletProvider();
    const [, setStandardError] = useRecoilState(standardErrorState);

    const button = useReturnFocus(focusAfter);

    // The picker is outside the page, so it would stay open on the next one.
    // Two addresses share a page, and going between them leaves this in place.
    const picker = useRef(null);
    useEffect(() => {
        const leavePage = () => picker.current?.leavePage();
        window.addEventListener("popstate", leavePage);
        return () => {
            window.removeEventListener("popstate", leavePage);
            leavePage();
        };
    }, []);

    const providerOptions = {
        frame: {
            package: ethProvider,
        },
    };

    /**
     * Read through the wallet only while it is on VinuChain; otherwise keep the
     * configured RPC.
     *
     * Web3Modal connects a wallet on whatever chain it happens to be, and the
     * read path is a whole-history fold cached per contract address and block
     * height. Pointed at another chain it continues a VinuChain fold up to a
     * foreign head, and the mixed events and impossible `lastIndexedBlock`
     * survive the disconnect. Writes still go to the wallet, which is what the
     * wrong-network banner is about.
     *
     * The lookup is skipped once `provider` is no longer the wallet provider:
     * a disconnect or a newer event landing while it waited has already set
     * the page up, and applying this result would undo that.
     *
     * A lookup that fails reads as "not VinuChain": the wallet may already be
     * on another chain, so the configured RPC is the safe reader.
     */
    const readThrough = async (provider) => {
        const network = await provider.getNetwork().catch(() => null);
        if (currentWalletProvider() !== provider) return;
        if (network?.chainId === config.networks.main.chainId) {
            setReadProvider(provider);
        } else {
            restoreDefaultReadProvider();
        }
    };

    const connectWallet = async ({ currentTarget }) => {
        // Safari focuses what is around a clicked button instead, so the button
        // could not pass the focus on when it goes away.
        if (document.activeElement?.contains(currentTarget)) {
            currentTarget.focus({ preventScroll: true });
        }

        // The wallet the page is using now, if any. Picking it again below is a
        // request for a different account of it.
        const previousWallet = walletProvider?.provider;

        // Web3Modal v1 appends a new #WEB3_CONNECT_MODAL_ID container every time
        // it is constructed but renders into the first one in the document, so
        // each click left one more empty container behind. Remove the previous
        // picker so this one renders into a container of its own.
        document
            .querySelectorAll("#WEB3_CONNECT_MODAL_ID")
            .forEach((container) => container.remove());

        const web3Modal = new Web3Modal({
            network: config.networks.main.chainId,
            cacheProvider: false,
            // SafePal is added per click: it is often only on
            // window.safepalProvider, which Web3Modal's injected entry never
            // reads. See common/safepal.js.
            providerOptions: {
                ...providerOptions,
                ...safePalProviderOptions(),
            },
            disableInjectedProvider: false,
        });
        // Force to prompt wallet selection
        web3Modal.clearCachedProvider();

        let wallet;

        try {
            const connecting = web3Modal.connect();
            // With a single wallet to offer it connects without a picker.
            if (web3Modal.show)
                picker.current = enterWalletPicker(currentTarget, focusAfter);
            wallet = await connecting;
        } catch (e) {
            if (e?.message) {
                setStandardError(formatError(e));
            } else {
                // Some wallets reject the promise without actually throwing an error.
                // In this situation we fail silently.
                console.log(e);
            }
            return;
        } finally {
            picker.current?.leave();
            picker.current = null;
        }

        setStandardError(null);

        const handleDisconnect = () => {
            setWalletProvider(null);
            restoreDefaultReadProvider();
        };

        /**
         * Follow the account the wallet reports. EIP-1193 passes the new
         * account list with the event, and an empty list means the wallet
         * locked or dropped this site. This used to read wallet.selectedAddress,
         * a deprecated MetaMask property other wallets (SafePal among them)
         * never set, which turned every account switch in those wallets into a
         * disconnect.
         */
        const handleAccountsChanged = async (accounts) => {
            // Accounts are read through ethers, not wallet.request: Web3Modal
            // still hands back legacy send/sendAsync providers that have none.
            // With the reported account: some wallets may still answer a read with
            // the old one.
            const regeneratedProvider = createWalletProvider(
                wallet,
                Array.isArray(accounts) ? accounts[0] : null
            );
            let current = accounts;
            if (!Array.isArray(current)) {
                const session = currentWalletProvider();
                current = await regeneratedProvider
                    .listAccounts()
                    .catch(() => null);
                // A failed read says nothing, and a session that changed or
                // ended while it was out is newer than its answer.
                if (current === null || currentWalletProvider() !== session) {
                    return;
                }
            }
            if (current.length > 0) {
                setWalletProvider(regeneratedProvider);
                await readThrough(regeneratedProvider);
            } else {
                handleDisconnect();
            }
        };

        // A chain change passes a chain id, not accounts, so it gets its own
        // handler: it used to share the account one and disconnect whenever
        // selectedAddress was missing. The provider is rebuilt, so the
        // wrong-network alert follows the wallet.
        const handleChainChanged = async () => {
            // A chain change does not bring back a session that has ended,
            // e.g. a wallet that reported no accounts when it locked.
            const session = currentWalletProvider();
            if (!session) return;
            const regeneratedProvider = createWalletProvider(
                wallet,
                session.page.account
            );
            setWalletProvider(regeneratedProvider);
            await readThrough(regeneratedProvider);
        };

        // Detaches the previous connection's handlers through the public
        // listener API first. See common/walletSubscription.js.
        replaceWalletSubscription(wallet, [
            ["disconnect", handleDisconnect],
            ["accountsChanged", handleAccountsChanged],
            ["chainChanged", handleChainChanged],
        ]);

        // Web3Modal hands back the same wallet without asking it anything the
        // user can see, so re-picking it would change nothing. Ask it for its
        // account picker; see common/accountPicker.js. A different wallet has
        // just been through its own connection prompt instead.
        const newProvider = createWalletProvider(wallet);
        if (isSameWallet(wallet, previousWallet)) {
            const session = currentWalletProvider();
            await requestAccountPicker(wallet);
            // The picker can also end the connection: the user may remove this
            // site's access or lock the wallet from it. A wallet that says so
            // through accountsChanged has already cleared the page; one that
            // revokes silently answers eth_accounts with an empty list. A
            // failed read proves neither, so it keeps the session.
            const accounts = await newProvider.listAccounts().catch(() => null);
            if (
                !pickerResultApplies(currentWalletProvider(), session, wallet)
            ) {
                return;
            }
            if (accounts?.length === 0) {
                handleDisconnect();
                return;
            }
            // The wallet reported the choice itself, so the page has it already.
            if (currentWalletProvider() !== session) return;
        }

        setWalletProvider(newProvider);
        await readThrough(newProvider);
    };

    return (
        <div className="vinunft-wallet">
            <button
                type="button"
                ref={button}
                className="vinunft-wallet__button"
                onClick={connectWallet}
            >
                <span
                    className={
                        "vinunft-wallet__status" +
                        (walletProvider ? " is-connected" : "")
                    }
                    aria-hidden="true"
                ></span>
                <span>
                    {walletProvider ? "Change Wallet" : "Connect Wallet"}
                </span>
            </button>
        </div>
    );
}
