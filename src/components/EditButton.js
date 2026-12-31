import React from "react";
import config from "../config";
import { ethers } from "ethers";
import { v1 } from "../common/abi";

import { currentWalletProvider, useWalletProvider } from "../common/provider";

import EditModal from "./EditModal";

import { requireVinuChain } from "../common/sendGuard";
import { useTransactionHelper } from "../common/transaction_status";

import { useSetRecoilState } from "recoil";
import { formatError, standardErrorState } from "../common/error";
import { exactNumber } from "../common/amounts";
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
    removed,
    onListingChange,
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

    const [checkError, setCheckError] = React.useState(null);
    const pending = React.useRef(null);
    // A dismissed draft or a different wallet cannot finish this check.
    React.useLayoutEffect(
        () => () => {
            pending.current = null;
        },
        [walletProvider, nftType, nftId]
    );
    const setStandardError = useSetRecoilState(standardErrorState);

    const { id: listingId, amount: oldAmount, price: oldPrice } = listing;
    const paymentToken = tokenAddressToId[listing.paymentToken];
    // Refreshes rebuild every row. Only changes to the offer matter for
    // price edits. Quantity edits also depend on the current availability.
    React.useLayoutEffect(() => {
        if (pending.current) pending.current.changed = true;
    }, [
        listingId,
        oldAmount,
        oldPrice,
        listing.seller,
        listing.paymentToken,
        removed,
    ]);
    React.useLayoutEffect(() => {
        if (pending.current?.editsAmount) pending.current.changed = true;
    }, [balance, availableAmount]);

    const edit = async (newAmount, newPrice) => {
        if (newAmount === null && newPrice === null) {
            setCheckError("Please enter an amount or a price.");
            return;
        }

        if (!nftId) {
            setCheckError("Could not determine the ID of the NFT.");
            return;
        }
        if (!walletProvider) {
            setCheckError("Please connect a wallet.");
            return;
        }

        setStandardError(null);
        setCheckError(null);

        const marketplaceContract = new ethers.Contract(
            marketplaceAddress,
            marketplaceABI,
            walletProvider
        );

        const request = { editsAmount: newAmount !== null };
        pending.current = request;
        const current = () =>
            pending.current === request &&
            currentWalletProvider() === walletProvider;
        let listingInfo;
        try {
            await requireVinuChain(walletProvider);
            listingInfo = await marketplaceContract.getListing(
                nftAddress,
                nftId,
                listingId
            );
        } catch (error) {
            if (current()) {
                pending.current = null;
                setCheckError(
                    `Could not check the listing before editing: ${formatError(
                        error
                    )}`
                );
            }
            return;
        }
        if (!current()) return;
        pending.current = null;
        if (request.changed) {
            setCheckError(
                "The listing or balance changed during the check. Review your edit and try again."
            );
            return;
        }
        if (
            listingInfo.seller !== listing.seller ||
            listingInfo.paymentToken !== listing.paymentToken
        ) {
            setCheckError("This listing has changed. Refresh and try again.");
            return;
        }

        if (!listingInfo.amount.eq(String(oldAmount))) {
            onListingChange({
                ...listing,
                amount: exactNumber(listingInfo.amount),
                price: formatTokenAmount(listingInfo.price, paymentToken),
            });
            onUpdate();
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
                String(expectedAmount),
                { from: listing.seller }
            );
        }

        onDismiss();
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
            onDismiss={onDismiss}
            onSubmit={edit}
            checkError={checkError}
            removed={removed}
            balance={balance}
            availableAmount={availableAmount}
            retryListings={retryListings}
            oldAmount={oldAmount}
            oldPrice={oldPrice}
            paymentToken={paymentToken}
        />
    );
}
