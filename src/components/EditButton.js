import React, { useState } from "react";
import config from "../config";
import { ethers } from "ethers";
import { v1 } from "../common/abi";

import { useWalletProvider } from "../common/provider";

import EditModal from "./EditModal";

import { useTransactionHelper } from "../common/transaction_status";

import { useSetRecoilState } from "recoil";
import { standardErrorState } from "../common/error";
import { formatTokenAmount, parseTokenAmount } from "../common/utils";
import { tokenAddressToId } from "../common/user";

export default function EditButton({
    nftType,
    nftId,
    listingId,
    availableAmount,
    retryListings,
    balance,
    onUpdate,
    oldAmount,
    oldPrice,
    paymentToken,
}) {
    const nftAddress = config.contractAddresses.v1[nftType];
    const marketplaceAddress = config.contractAddresses.v1.marketplace;
    const marketplaceABI = v1.marketplace;

    const [walletProvider] = useWalletProvider();

    const handleTransaction = useTransactionHelper();

    const [editModalOpen, setEditModalOpen] = useState(false);
    const setStandardError = useSetRecoilState(standardErrorState);

    const edit = async (newAmount, newPrice) => {
        if (newAmount === null && newPrice === null) {
            setStandardError("Please enter an amount or a price.");
            return;
        }

        if (!nftId) {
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

        // Retrieve a fresh price
        const listingInfo = await marketplaceContract.getListing(
            nftAddress,
            nftId,
            listingId
        );

        const paymentToken = tokenAddressToId[listingInfo.paymentToken];

        if (newPrice === null) {
            newPrice = formatTokenAmount(listingInfo.price, paymentToken);
        }

        const contractWithSigner = marketplaceContract.connect(
            walletProvider.getSigner()
        );

        // If we update the amount, we do not want the amount to change in the middle of the transaction
        const expectedAmount = newAmount === null ? -1 : oldAmount;

        if (newAmount === null) {
            newAmount = -1;
        }

        async function edit() {
            return await contractWithSigner.editListing(
                nftAddress,
                nftId,
                listingId,
                parseTokenAmount(newPrice, paymentToken).toString(),
                String(newAmount),
                String(expectedAmount)
            );
        }

        const { success } = await handleTransaction(
            edit,
            `Edit listing for NFT #${nftId}`
        );
        if (success && onUpdate) {
            onUpdate();
        }
    };

    return (
        <div>
            <button
                style={{ width: "7ch" }}
                className="button is-black is-small mr-1"
                onClick={() => setEditModalOpen(true)}
            >
                Edit
            </button>
            <EditModal
                isOpen={editModalOpen}
                setIsOpen={setEditModalOpen}
                onClose={edit}
                balance={balance}
                availableAmount={availableAmount}
                retryListings={retryListings}
                oldAmount={oldAmount}
                oldPrice={oldPrice}
                paymentToken={paymentToken}
            />
        </div>
    );
}
