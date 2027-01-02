import config from "../config";

/**
 * A token's metadata document, as validated before anything renders it.
 *
 * `mint` stores whatever string it is handed, so every field here is written by
 * a stranger and read in a viewer's browser. A nested object or an array where
 * a string belongs throws inside React's render, and this app has no error
 * boundary — one hostile token would blank whichever page is showing it.
 *
 * Unknown keys are stripped rather than rejected: `external_link`,
 * `animation_url` and friends are not rendered by this app, and a field that
 * never enters state cannot later be picked up by a component that has
 * forgotten where it came from. `null` is accepted because real metadata writes
 * an absent field that way; that is a token saying it has no description, not a
 * malformed token, and the page reports the two differently.
 *
 * Written by hand because every page that shows a token needs it, and a schema
 * library here would put that library in every first load.
 */
const MAX_LENGTHS = {
    name: 512,
    description: 8192,
    image: 2048,
    // A text NFT carries its whole body inline as a data: URI, so this is
    // bounded by the media cap rather than by a plausible URL length.
    text_uri: config.maxMediaFetchBytes,
};

/** The known fields of a parsed metadata document, or null if it is refused. */
export function validateTokenMetadata(raw) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return null;
    }
    const value = {};
    for (const [key, max] of Object.entries(MAX_LENGTHS)) {
        if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
        const field = raw[key];
        if (
            field !== null &&
            (typeof field !== "string" || field.length > max)
        ) {
            return null;
        }
        value[key] = field;
    }
    return value;
}
