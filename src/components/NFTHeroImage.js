import React, { useEffect, useRef, useState } from "react";
import Skeleton from "react-loading-skeleton";
import { watchHeroDownload } from "../common/nftInfo";

/**
 * One attempt at the image. Mounted afresh for every source, so its state, its
 * timer and its events can only ever be about that source.
 */
function HeroSource({ src, isLast, alt, onGiveUp }) {
    const ref = useRef(null);
    const [loaded, setLoaded] = useState(false);

    // Taking an <img> off the page does not stop its download: the browser
    // keeps a loading image alive. Clearing its src does, except in WebKit.
    useEffect(() => {
        const img = ref.current;
        // Only a hot reload runs this again on an <img> it has cleared.
        if (!img.hasAttribute("src")) img.src = src;
        return () => img.removeAttribute("src");
    }, []);

    useEffect(() => {
        if (loaded) return;
        return watchHeroDownload({
            isLast,
            // The browser knows an image's size as soon as its first bytes are
            // in, long before it has loaded. (Except an SVG's in Chromium and
            // Firefox, and an AVIF's in Firefox and WebKit: those count as
            // silent until complete.)
            hasStarted: () => ref.current.naturalWidth > 0,
            giveUp: onGiveUp,
        });
        // The parent keys this on the source, so onGiveUp never goes stale.
    }, [loaded]);

    return (
        <img
            ref={ref}
            className="imageNft"
            alt={alt}
            // Lowercase because React 18 passes the attribute through but only
            // React 19 knows the camelCase prop. Set before src, so it already
            // applies when the request starts.
            fetchpriority="high"
            // Like the scripted fetch, sends and stores no gateway cookies.
            crossOrigin="anonymous"
            src={src}
            onLoad={() => setLoaded(true)}
            onError={onGiveUp}
        />
    );
}

/** Fallback over one list of sources; a new list mounts a new one. */
function HeroSources({ sources, alt, onUnavailable }) {
    const [index, setIndex] = useState(0);
    return (
        <HeroSource
            key={index}
            src={sources[index]}
            isLast={index === sources.length - 1}
            alt={alt}
            onGiveUp={() =>
                index + 1 < sources.length
                    ? setIndex(index + 1)
                    : onUnavailable()
            }
        />
    );
}

/**
 * The item page's image, loaded by the browser rather than by script.
 *
 * `sources` comes from heroImageSources (src/common/nftInfo.js), which has
 * already refused anything outside the allowlist; its comment records what
 * replaces each protection of the scripted fetch. Null means the source is not
 * known yet, and holds the same box the image will fill.
 *
 * A source that fails, or takes longer than watchHeroDownload allows, is
 * cancelled and gives way to the next one. `onUnavailable` runs once none is
 * left.
 */
export default function NFTHeroImage({ sources, alt, onUnavailable }) {
    if (!sources) {
        return (
            <div className="imageNft">
                <Skeleton height="100%" />
            </div>
        );
    }
    return (
        <HeroSources
            key={sources.join("\n")}
            sources={sources}
            alt={alt}
            onUnavailable={onUnavailable}
        />
    );
}
