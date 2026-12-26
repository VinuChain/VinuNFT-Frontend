import React from "react";
import Skeleton from "react-loading-skeleton";
import Address from "./Address";

export default function NFTOwners({ balances }) {
    return (
        <div>
            {balances ? (
                Object.keys(balances).map((owner, index) => {
                    return (
                        <div key={index}>
                            <p className="is-size-6 nft-quantity">
                                {balances[owner].toString()} <span>×</span>{" "}
                                <span>
                                    <Address
                                        address={owner}
                                        shorten
                                        nChar={8}
                                    />
                                </span>
                            </p>
                        </div>
                    );
                })
            ) : (
                <Skeleton />
            )}
        </div>
    );
}
