import { defaultSchema as rehypeDefaultSchema } from "rehype-sanitize";

/*
 * The rehype-sanitize allowlists for user-authored NFT content, kept apart from
 * the form schemas so that showing a token never ships a form library.
 */

const validMarkdown = { ...rehypeDefaultSchema };

const validHTML = {
    ...rehypeDefaultSchema,
    attributes: {
        ...rehypeDefaultSchema.attributes,
        "*": [...rehypeDefaultSchema.attributes["*"], "class", "className"],
    },
};

export default { validHTML, validMarkdown };
