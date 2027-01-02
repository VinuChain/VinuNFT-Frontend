import React from "react";
import { SandboxedContent } from "./HTMLViewer";

const loadMarkdownSanitizer = () =>
    import("../common/sanitize").then((module) => module.sanitizeMarkdown);

export default function MarkdownViewer({
    source,
    title = "Markdown content of this NFT",
}) {
    return (
        <SandboxedContent
            source={source}
            title={title}
            loadSanitizer={loadMarkdownSanitizer}
        />
    );
}
