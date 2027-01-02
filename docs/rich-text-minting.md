# Rich Text Minting

## Current State

For text NFTs, the mint form offers plain text and Markdown. It offers no HTML,
because HTML has a broader tag and attribute surface than Markdown. Adding it
needs a separate sanitizer review and editor copy that matches the actual allowed
schema.

HTML tokens minted directly on the contract still render, on cards and the NFT
page.

## Sanitizer

Both formats go through `src/common/sanitize.js` before they are shown:

- Markdown, in the editor preview and through `MarkdownViewer`, uses
  `sanitizeSchemas.validMarkdown`.
- HTML, through `HTMLViewer`, uses `sanitizeSchemas.validHTML`.

## Disallowed Content

Scripts, inline styles, unsafe URL protocols, and arbitrary data URLs stay
disallowed. The HTML sanitizer must not add `style` or broad `data` URL support.

## UI Warning

The mint form states that markdown is sanitized before preview and display.
Users should expect unsupported markup to be removed.

## Rollback

If unsafe rendering is found:

1. Make `deriveTokenType` in `src/common/nftInfo.js` return `text/plain` for the
   affected format. For Markdown, that means both `data:text/markdown` and
   `ipfs://` text tokens. Cards and the NFT page then show the source as plain
   text, for tokens that already exist too.
2. For Markdown, remove the option from the mint selector.
3. Keep the schema and test guardrails in place until the sanitizer issue is
   fixed.
