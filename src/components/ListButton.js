import React, { useState } from "react";
import { ethers } from "ethers";
import { v1 } from "../common/abi";
import ListModal from "./ListModal";
import config from "../config";
import { useWalletProvider } from "../common/provider";
import { useTransactionHelper } from "../common/transaction_status";

import { useSetRecoilState } from "recoil";
import { standardErrorState } from "../common/error";
import { parseTokenAmount } from "../common/utils";

export default function ListButton({
    nftType,
    id,
    userBalance,
    userAvailableAmount,
    retryListings,
    onUpdate,
    walletAddress,
}) {
    const nftAddress = config.contractAddresses.v1[nftType];
    const marketplaceAddress = config.contractAddresses.v1.marketplace;
    const marketplaceABI = v1.marketplace;

    const [walletProvider] = useWalletProvider();
    const handleTransaction = useTransactionHelper();

    const [listModalOpen, setListModalOpen] = useState(false);
    const setStandardError = useSetRecoilState(standardErrorState);

    const list = async (amount, paymentToken, price) => {
        if (amount === null) {
            setStandardError("Please enter an amount.");
            return;
        }
        if (price === null) {
            setStandardError("Please enter a price.");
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

        const marketplaceContract = new ethers.Contract(
            marketplaceAddress,
            marketplaceABI,
            walletProvider
        );
        const contractWithSigner = marketplaceContract.connect(
            walletProvider.getSigner()
        );
        const transactionFunction = async () =>
            await contractWithSigner.listToken(
                nftAddress,
                id,
                config.tokens[paymentToken].address,
                parseTokenAmount(price, paymentToken),
                String(amount)
            );

        const { success } = await handleTransaction(
            transactionFunction,
            `List NFT #${id}`
        );
        if (success && onUpdate) {
            onUpdate();
        }
    };

    return (
        <div>
            {userBalance > 0 && (
                <button
                    className="button is-black"
                    onClick={() => setListModalOpen(true)}
                >
                    List
                </button>
            )}
            {(listModalOpen || userBalance > 0) && (
                <ListModal
                    nftType={nftType}
                    isOpen={listModalOpen}
                    setIsOpen={setListModalOpen}
                    onClose={list}
                    balance={userBalance}
                    availableAmount={userAvailableAmount}
                    retryListings={retryListings}
                    id={id}
                    walletAddress={walletAddress}
                    onUpdate={onUpdate}
                />
            )}
        </div>
    );
}
