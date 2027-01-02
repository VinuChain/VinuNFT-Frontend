import React from "react";
import { SandboxedContent } from "./HTMLViewer";

const loadMarkdownSanitizer = () =>
    import("../common/sanitize").then((module) => module.sanitizeMarkdown);

export default function MarkdownViewer({ source, title }) {
    return (
        <SandboxedContent
            source={source}
            title={title ?? "Markdown content of this NFT"}
            announce={title === undefined}
            loadSanitizer={loadMarkdownSanitizer}
        />
    );
}
