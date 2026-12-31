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
import { useSetRecoilState } from "recoil";
import { toast } from "react-toastify";
import { asLastingError, standardErrorState } from "../common/error";
import { safePalProviderOptions } from "../common/safepal";
import { isFocusInView, keepInViewNextFrame } from "../common/keepInView";
import { useReturnFocus } from "../common/returnFocus";
import { enterWalletPicker } from "../common/walletPickerKeyboard";
import { replaceWalletSubscription } from "../common/walletSubscription";
import {
    isSameWallet,
    pickerResultApplies,
    requestAccountPicker,
} from "../common/accountPicker";

const NO_WALLET =
    "No wallet found. Get MetaMask (metamask.io) or SafePal (safepal.com), " +
    "then reload. On a phone, open this page in that app.";

const NOT_CONNECTED =
    "That wallet did not connect. Unlock it, look for a request that is " +
    "already open in it, then try again.";

// What Web3Modal rejects with when the visitor closes the picker.
const PICKER_CLOSED = "Modal closed by user";

// A page can have two of these buttons, and a wallet can take its time. One that
// answers late does not replace a wallet that was chosen, and connected, since.
let attempts = 0;
let connectedAttempt = 0;
let disconnects = 0;

/**
 * Where the page drops the button once a wallet is connected, `focusAfter` is a
 * ref to what gets its focus.
 */
export default function WalletButton({ focusAfter }) {
    const [, setReadProvider] = useReadProvider();
    const [walletProvider, setWalletProvider] = useWalletProvider();
    const setStandardError = useSetRecoilState(standardErrorState);

    const button = useReturnFocus(focusAfter);

    const clearOwnError = () =>
        setStandardError((error) =>
            [NO_WALLET, NOT_CONNECTED].includes(error?.message) ? null : error
        );

    // Once the last one has left the page, so that the same words are announced
    // again. The error can cover the button that was just pressed.
    const showError = (message, isNeeded = () => true) =>
        setTimeout(() => {
            if (!isNeeded()) return;
            const inView = isFocusInView() ? document.activeElement : null;
            setStandardError(asLastingError(message));
            if (inView) keepInViewNextFrame(inView);
        });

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

        const attempt = ++attempts;
        const connectedBefore = connectedAttempt;
        const disconnectsBefore = disconnects;
        const walletBefore = currentWalletProvider()?.provider;
        clearOwnError();

        // SafePal is added per click: it is often only on
        // window.safepalProvider, which Web3Modal's injected entry never
        // reads. See common/safepal.js.
        const providerOptions = safePalProviderOptions();
        const hasWallet =
            window.ethereum ||
            window.web3 ||
            Object.keys(providerOptions).length > 0;
        if (!hasWallet) {
            showError(NO_WALLET);
            return;
        }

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
            providerOptions,
            disableInjectedProvider: false,
        });
        // Force to prompt wallet selection
        web3Modal.clearCachedProvider();

        let wallet;
        let hasPicker;
        let isNewWallet;
        let newProvider;

        try {
            try {
                const connecting = web3Modal.connect();
                // With a single wallet to offer it connects without a picker.
                hasPicker = web3Modal.show;
                if (hasPicker)
                    picker.current = enterWalletPicker(
                        currentTarget,
                        focusAfter
                    );
                wallet = await connecting;
            } finally {
                picker.current?.leave();
                picker.current = null;
            }
            // Picking the wallet that the page is using is a request for a
            // different account of it. Not if it left since, even if it came
            // back just before it answered.
            isNewWallet = !(
                disconnects === disconnectsBefore &&
                isSameWallet(wallet, walletBefore) &&
                isSameWallet(wallet, currentWalletProvider()?.provider)
            );
            newProvider = createWalletProvider(wallet);
            if (isNewWallet) {
                // Some wallets answer the request without an account, e.g.
                // while they are locked.
                const [account] = await newProvider.listAccounts();
                if (!account) throw new Error("The wallet gave no account");
                // ethers keeps to the first network it saw, and the wallet can
                // have moved while it was asked.
                newProvider = createWalletProvider(wallet, account);
            }
        } catch (e) {
            // Web3Modal drops the wallet's own error, so there is no reason to
            // give.
            console.log(e);
            if (e !== PICKER_CLOSED) {
                // Not once a newer choice has connected. Without a picker both
                // presses asked the same wallet, so either one is enough.
                showError(
                    NOT_CONNECTED,
                    () =>
                        !currentWalletProvider() ||
                        (hasPicker
                            ? connectedAttempt < attempt
                            : connectedAttempt === connectedBefore)
                );
            }
            return;
        }
        if (connectedAttempt > attempt && currentWalletProvider()) return;
        // Pressed twice, a wallet can answer both requests.
        const isAnnounced =
            connectedAttempt !== connectedBefore &&
            isSameWallet(wallet, currentWalletProvider()?.provider);
        connectedAttempt = attempt;

        setStandardError(null);

        const handleDisconnect = () => {
            disconnects++;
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
                // An error beside a connected wallet is about another one.
                if (!currentWalletProvider()) clearOwnError();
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
        if (!isNewWallet) {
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
        // The menu of a narrow page is closed by now, with the button in it.
        // The bridge page says it in its form.
        const isInSight =
            focusAfter?.current ||
            document.querySelector(".vinunft-header .vinunft-wallet__button")
                ?.offsetParent;
        if (isNewWallet && !isAnnounced && !isInSight) {
            toast.success("Wallet connected", { position: "bottom-right" });
        }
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
