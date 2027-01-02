import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import rehypeParse from "rehype-parse";
import rehypeSanitize from "rehype-sanitize";
import rehypeStringify from "rehype-stringify";
import sanitizeSchemas from "./sanitizeSchemas";

/*
 * The one sanitisation contract for user-authored NFT content.
 *
 * `sanitizeMarkdown` and `sanitizeHtml` render published content and the editor
 * preview uses `markdownRehypePlugins`; `test/sanitize.test.mjs` attacks all
 * three. The preview must never let through markup the final render would strip.
 * The two do not look the same yet: the editor also renders GitHub Flavored
 * Markdown (tables, strikethrough, task lists, bare links, footnotes), and the
 * final render does not.
 *
 * Sanitisation is the first of two layers. Both viewers additionally render the
 * result into `<iframe sandbox="allow-same-origin">`, so even a bypass here
 * lands in a context with scripts, forms, popups and top-level navigation
 * disabled. Same-origin is the one flag granted, because the viewers measure
 * their own height through the frame's DOM; it is harmless only for as long as
 * `allow-scripts` stays absent.
 */

/**
 * The rehype plugin list for the Markdown editor's live preview.
 *
 * `@uiw/react-md-editor` renders its own preview, so it cannot call
 * `sanitizeMarkdown` directly. The schema here must stay the one
 * `sanitizeMarkdown` uses.
 */
export function markdownRehypePlugins() {
    return [() => rehypeSanitize(sanitizeSchemas.validMarkdown)];
}

export function sanitizeMarkdown(source) {
    return String(
        unified()
            .use(remarkParse)
            .use(remarkRehype)
            .use(rehypeSanitize, sanitizeSchemas.validMarkdown)
            .use(rehypeStringify)
            .processSync(source ?? "")
    );
}

export function sanitizeHtml(source) {
    return String(
        unified()
            .use(rehypeParse, { fragment: true })
            .use(rehypeSanitize, sanitizeSchemas.validHTML)
            .use(rehypeStringify)
            .processSync(source ?? "")
    );
}
