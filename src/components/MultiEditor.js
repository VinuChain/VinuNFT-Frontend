import React from "react";
import MDEditor from "@uiw/react-md-editor";
import { defaultCommands } from "../common/commands";
import { markdownRehypePlugins } from "../common/sanitize";

const styles = {
    link: {
        textDecoration: "underline",
    },
};

// Carries @uiw/react-md-editor, so only /mint loads it, with a dynamic import
// (see MarkdownEditor in src/pages/mint.js). Importing it statically, or
// exporting it from components/index.js, puts the editor back on every route.
export default function MultiEditor({ value, setValue }) {
    return (
        <div>
            <MDEditor
                value={value}
                onChange={setValue}
                highlightEnable={false}
                // Same plugin list the published render uses, so
                // the preview cannot become more permissive than what
                // buyers eventually see.
                previewOptions={{
                    rehypePlugins: markdownRehypePlugins(),
                }}
                commands={defaultCommands}
            />
            <article className="message is-info is-small mt-2">
                <div className="message-body">
                    <p>
                        For help regarding Markdown, see the{" "}
                        <a
                            style={styles.link}
                            target="_blank"
                            rel="noopener noreferrer"
                            href="https://docs.github.com/en/github/writing-on-github/getting-started-with-writing-and-formatting-on-github/basic-writing-and-formatting-syntax"
                        >
                            GitHub Flavored Markdown guide
                        </a>{" "}
                        and the{" "}
                        <a
                            style={styles.link}
                            target="_blank"
                            rel="noopener noreferrer"
                            href="https://github.github.com/gfm/"
                        >
                            official spec
                        </a>
                        .
                    </p>
                </div>
            </article>
        </div>
    );
}
