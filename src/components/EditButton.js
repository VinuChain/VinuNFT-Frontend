import React from "react";
import config from "../config";
import { ethers } from "ethers";
import { v1 } from "../common/abi";

import { currentWalletProvider, useWalletProvider } from "../common/provider";

import EditModal from "./EditModal";

import { useTransactionHelper } from "../common/transaction_status";

import { useSetRecoilState } from "recoil";
import { formatError, standardErrorState } from "../common/error";
import { formatTokenAmount, parseTokenAmount } from "../common/utils";
import { tokenAddressToId } from "../common/user";

export default function EditButton({ onClick }) {
    return (
        <button
            style={{ width: "7ch" }}
            className="button is-black is-small mr-1"
            onClick={onClick}
        >
            Edit
        </button>
    );
}

export function ListingEditor({
    nftType,
    nftId,
    listing,
    balance,
    availableAmount,
    retryListings,
    onDismiss,
    onUpdate,
}) {
    const nftAddress = config.contractAddresses.v1[nftType];
    const marketplaceAddress = config.contractAddresses.v1.marketplace;
    const marketplaceABI = v1.marketplace;

    const [walletProvider] = useWalletProvider();

    const handleTransaction = useTransactionHelper();

    const active = React.useRef(true);
    React.useEffect(() => {
        active.current = true;
        return () => {
            active.current = false;
        };
    }, []);
    const setStandardError = useSetRecoilState(standardErrorState);

    if (!listing) return null;
    const { id: listingId, amount: oldAmount, price: oldPrice } = listing;
    const paymentToken = tokenAddressToId[listing.paymentToken];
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
        const current = () =>
            active.current && currentWalletProvider() === walletProvider;
        let listingInfo;
        try {
            listingInfo = await marketplaceContract.getListing(
                nftAddress,
                nftId,
                listingId
            );
        } catch (error) {
            if (current())
                setStandardError(
                    `Could not check the listing before editing: ${formatError(
                        error
                    )}`
                );
            return;
        }
        if (!current()) return;
        if (
            listingInfo.seller !== listing.seller ||
            listingInfo.paymentToken !== listing.paymentToken
        ) {
            setStandardError(
                "This listing has changed. Refresh and try again."
            );
            return;
        }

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
        <EditModal
            isOpen
            setIsOpen={onDismiss}
            onClose={edit}
            balance={balance}
            availableAmount={availableAmount}
            retryListings={retryListings}
            oldAmount={oldAmount}
            oldPrice={oldPrice}
            paymentToken={paymentToken}
        />
    );
}
