import config from "../config";
import { ethers } from "ethers";

const tokenAddressToId = {};

for (const [tokenId, tokenInfo] of Object.entries(config.tokens)) {
    tokenAddressToId[ethers.utils.getAddress(tokenInfo.address)] = tokenId;
    tokenAddressToId[tokenInfo.address.toLowerCase()] = tokenId;
}

export { tokenAddressToId };
