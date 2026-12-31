import { T, useGT } from "gt-react";
import { createMarkdownRenderer } from "../chat/markdownRenderer";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

// Shared project text may come from another member. Only load a URL on an explicit click.
const projectMarkdown = createMarkdownRenderer({
  markdown: { math: false, breaks: true, escapeHtml: true, insights: false, extensions: {} },
  components: {
    img: ({ alt }) => <>{alt}</>,
    a: ({ href, children }) =>
      href ? (
        <a href={href} target="_blank" rel="noopener noreferrer">
          {children}
        </a>
      ) : (
        <>{children}</>
      ),
  },
  urlTransform: (url, key) => (key === "href" && /^https?:\/\//i.test(url) ? url : ""),
});

export function ProjectMarkdown({ text }: { text: string }) {
  return (
    <div className="chat-markdown min-w-0 overflow-x-auto wrap-anywhere text-sm">
      {projectMarkdown.element(projectMarkdown.parse(text))}
    </div>
  );
}

export function MarkdownMode({
  value,
  onChange,
}: {
  value: "edit" | "preview";
  onChange: (value: "edit" | "preview") => void;
}) {
  const gt = useGT();
  return (
    <ToggleGroup
      aria-label={gt`Markdown`}
      value={[value]}
      onValueChange={([next]) => {
        if (next === "edit" || next === "preview") onChange(next);
      }}
    >
      <Toggle value="edit">
        <T>Edit</T>
      </Toggle>
      <Toggle value="preview">
        <T>Preview</T>
      </Toggle>
    </ToggleGroup>
  );
}
