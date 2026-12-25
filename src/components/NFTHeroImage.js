import React, { useEffect, useState } from "react";
import Skeleton from "react-loading-skeleton";
import config from "../config";

/**
 * The item page's image, loaded by the browser rather than by script.
 *
 * `sources` comes from heroImageSources (src/common/nftInfo.js), which has
 * already refused anything outside the allowlist; its comment records what
 * replaces each protection of the scripted fetch. Null means the source is not
 * known yet, and holds the same box the image will fill.
 *
 * A source that fails, or has not loaded within `mediaFetchTimeoutMs`, gives
 * way to the next one. `onUnavailable` runs once none is left.
 */
export default function NFTHeroImage({ sources, alt, onUnavailable }) {
    // Tied to the list it was counted against, so a new list starts at its
    // first source without an effect to reset it.
    const [progress, setProgress] = useState({ sources, index: 0 });
    const [loadedSrc, setLoadedSrc] = useState(null);
    const index = progress.sources === sources ? progress.index : 0;
    const src = sources?.[index];

    const tryNext = () => {
        if (index + 1 < sources.length) {
            setProgress({ sources, index: index + 1 });
        } else {
            onUnavailable();
        }
    };

    useEffect(() => {
        if (!src || loadedSrc === src) return;
        const timer = setTimeout(tryNext, config.mediaFetchTimeoutMs);
        return () => clearTimeout(timer);
    }, [sources, src, loadedSrc]);

    if (!src) {
        return (
            <div className="imageNft">
                <Skeleton height="100%" />
            </div>
        );
    }

    return (
        <img
            // One element per source: a late event from the one given up on
            // cannot be read as an answer from the one that replaced it.
            key={src}
            className="imageNft"
            alt={alt}
            // Lowercase because React 18 passes the attribute through but only
            // React 19 knows the camelCase prop. Set before src, so it already
            // applies when the request starts.
            fetchpriority="high"
            src={src}
            onLoad={() => setLoadedSrc(src)}
            onError={tryNext}
        />
    );
}
