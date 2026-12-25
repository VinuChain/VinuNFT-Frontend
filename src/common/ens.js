import { atom, useRecoilState } from "recoil";
import config from "../config";
import { ensProvider } from "./provider";

const ensInfoState = atom({
    key: "ensInfo",
    default: {},
});
const queriesState = atom({
    key: "queries",
    default: [],
});

const useEns = () => {
    const [ensInfo, setEnsInfo] = useRecoilState(ensInfoState);
    const [queries, setQueries] = useRecoilState(queriesState);

    const updateEns = async (address) => {
        setQueries([...queries, address]);

        const ensAddress = await ensProvider.lookupAddress(address);

        setEnsInfo((currentEnsInfo) => ({
            ...currentEnsInfo,
            [address]: {
                value: ensAddress,
                expiration: new Date(
                    new Date().getTime() + config.ens.cacheExpiration
                ),
            },
        }));

        setQueries((currentQueries) =>
            currentQueries.filter((query) => query !== address)
        );
    };

    const addressShouldBeUpdated = (address) => {
        return (
            (!ensInfo[address] ||
                new Date(ensInfo[address].expiration) < new Date()) &&
            !queries.includes(address)
        );
    };

    const lookupEns = (address) => {
        if (!address) return address;

        const update = addressShouldBeUpdated(address);

        if (update) {
            // Note: this doesn't block the function's execution
            updateEns(address);
        }

        return ensInfo[address]?.value;
    };

    return { lookupEns };
};

export { useEns };
