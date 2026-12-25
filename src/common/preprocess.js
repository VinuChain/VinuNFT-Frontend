import React from "react";
import { RecoilRoot } from "recoil";
import Wrapper from "../Wrapper";

const wrapPageElement = ({ element }) => {
    return (
        <RecoilRoot>
            <Wrapper>{element}</Wrapper>
        </RecoilRoot>
    );
};

export { wrapPageElement };
