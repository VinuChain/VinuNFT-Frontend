import React, { useState } from "react";

import { withTimeout } from "../common/wrap";
import {
    currentWalletProvider,
    useWalletProvider,
    ensProvider,
} from "../common/provider";

import TransferModal from "./TransferModal";
import { useTransactionHelper } from "../common/transaction_status";
import { useSetRecoilState } from "recoil";
import { standardErrorState } from "../common/error";
import config from "../config";
import { v1 } from "../common/abi";
import { ethers } from "ethers";

export default function TransferButton({
    nftType,
    id,
    walletAddress,
    balance,
    availableAmount,
    retryListings,
    onUpdate,
}) {
    const nftAddress = config.contractAddresses.v1[nftType];
    const nftABI = v1[nftType];
    const [walletProvider] = useWalletProvider();
    const active = React.useRef(true);
    React.useEffect(() => {
        active.current = true;
        return () => {
            active.current = false;
        };
    }, []);
    const current = () =>
        active.current && currentWalletProvider() === walletProvider;

    const handleTransaction = useTransactionHelper();

    const [transferModalOpen, setTransferModalOpen] = useState(false);

    const setStandardError = useSetRecoilState(standardErrorState);

    const transfer = async (to, amount) => {
        if (to === null) {
            setStandardError("Please enter a valid address.");
            return;
        }

        if (amount === null) {
            setStandardError("Please enter an amount.");
            return;
        }

        if (!id) {
            setStandardError("Could not determine the ID of the NFT.");
            return;
        }
        if (!walletProvider) {
            setStandardError("Please connect a wallet.");
            return;
        }

        setStandardError(null);

        if (to.includes(".eth")) {
            let resolved = null;
            try {
                resolved = await withTimeout(ensProvider.resolveName(to));
            } catch {
                // A lookup that fails on the network and a name that does not
                // exist mean the same thing here: the gift has nowhere to go.
            }

            if (!current()) return;
            if (!resolved) {
                setStandardError("Could not resolve ENS name.");
                return;
            }

            to = resolved;
        }

        const nftContract = new ethers.Contract(
            nftAddress,
            nftABI,
            walletProvider
        );

        const contractWithSigner = nftContract.connect(
            walletProvider.getSigner()
        );

        const transactionFunction = async () =>
            await contractWithSigner.safeTransferFrom(
                walletAddress,
                to,
                id,
                String(amount),
                []
            );
        const { success } = await handleTransaction(
            transactionFunction,
            `Transfer NFT #${id}`
        );
        if (success && onUpdate) {
            onUpdate();
        }
    };

    return (
        <div>
            <button
                className="button is-black is-small mr-1"
                onClick={() => setTransferModalOpen(true)}
            >
                Gift
            </button>
            <TransferModal
                isOpen={transferModalOpen}
                setIsOpen={setTransferModalOpen}
                onClose={transfer}
                balance={balance}
                availableAmount={availableAmount}
                retryListings={retryListings}
            />
        </div>
    );
}
