import { useEffect, useId, useState } from "react";
import { Node, mergeAttributes } from "@tiptap/core";
import {
  NodeViewContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type ReactNodeViewProps,
} from "@tiptap/react";
import CodeBlock from "@tiptap/extension-code-block";
import Image from "@tiptap/extension-image";
import { ChevronDown, ChevronRight, Trash2 } from "lucide-react";

const LIGHT_MERMAID_THEME = {
  background: "#fffefa",
  mainBkg: "#e6eadf",
  primaryColor: "#e6eadf",
  primaryTextColor: "#252c26",
  primaryBorderColor: "#325742",
  secondaryColor: "#f1f0e9",
  secondaryTextColor: "#252c26",
  secondaryBorderColor: "#646c63",
  tertiaryColor: "#faf9f5",
  tertiaryTextColor: "#252c26",
  tertiaryBorderColor: "#d6d9cd",
  lineColor: "#325742",
  textColor: "#252c26",
  clusterBkg: "#faf9f5",
  clusterBorder: "#d6d9cd",
  edgeLabelBackground: "#fffefa",
  actorBkg: "#e6eadf",
  actorBorder: "#325742",
  actorTextColor: "#252c26",
  signalColor: "#325742",
  signalTextColor: "#252c26",
  noteBkgColor: "#f1f0e9",
  noteBorderColor: "#d6d9cd",
  noteTextColor: "#252c26",
};

const DARK_MERMAID_THEME = {
  background: "#202823",
  mainBkg: "#303e33",
  primaryColor: "#303e33",
  primaryTextColor: "#e7ebe1",
  primaryBorderColor: "#a9c5a6",
  secondaryColor: "#171e19",
  secondaryTextColor: "#e7ebe1",
  secondaryBorderColor: "#646c63",
  tertiaryColor: "#1a201d",
  tertiaryTextColor: "#e7ebe1",
  tertiaryBorderColor: "#39443b",
  lineColor: "#a9c5a6",
  textColor: "#e7ebe1",
  clusterBkg: "#1a201d",
  clusterBorder: "#39443b",
  edgeLabelBackground: "#202823",
  actorBkg: "#303e33",
  actorBorder: "#a9c5a6",
  actorTextColor: "#e7ebe1",
  signalColor: "#a9c5a6",
  signalTextColor: "#e7ebe1",
  noteBkgColor: "#171e19",
  noteBorderColor: "#39443b",
  noteTextColor: "#e7ebe1",
};

let mermaidQueue = Promise.resolve();

function renderMermaid(
  id: string,
  code: string,
  dark: boolean,
): Promise<{ svg?: string; error?: string }> {
  const task = mermaidQueue.then(async () => {
    try {
      const { default: mermaid } = await import("mermaid");
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: "base",
        fontFamily:
          'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
        themeVariables: dark ? DARK_MERMAID_THEME : LIGHT_MERMAID_THEME,
      });
      const { svg } = await mermaid.render(id, code);
      return { svg };
    } catch (err) {
      document.getElementById(id)?.remove();
      document.getElementById("d" + id)?.remove();
      return {
        error: err instanceof Error ? err.message : "Invalid Mermaid syntax",
      };
    }
  });
  mermaidQueue = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

function useDocumentDark() {
  const [dark, setDark] = useState(
    () =>
      typeof document !== "undefined" &&
      document.documentElement.dataset.theme === "dark",
  );
  useEffect(() => {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    const sync = () => setDark(root.dataset.theme === "dark");
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, []);
  return dark;
}

function FigureView({ node, selected }: ReactNodeViewProps) {
  const src = String(node.attrs.src || "");
  const alt = String(node.attrs.alt || "");
  const title = node.attrs.title ? String(node.attrs.title) : undefined;
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  return (
    <NodeViewWrapper
      as="figure"
      className={selected ? "note-figure selected" : "note-figure"}
      data-figure="true"
      contentEditable={false}
    >
      <div className="note-figure-frame">
        {failed ? (
          <div className="note-figure-missing">
            Figure unavailable{alt ? `: ${alt}` : ""}
          </div>
        ) : (
          <img
            src={src}
            alt={alt}
            title={title}
            loading="lazy"
            onError={() => setFailed(true)}
          />
        )}
      </div>
      {alt && <figcaption>{alt}</figcaption>}
    </NodeViewWrapper>
  );
}

function CodeBlockView({ node }: ReactNodeViewProps) {
  const language = String(node.attrs.language || "").trim();
  const isMermaid = language.toLowerCase() === "mermaid";
  const source = node.textContent;
  const dark = useDocumentDark();
  const rawId = useId();
  const [editing, setEditing] = useState(false);
  const [svg, setSvg] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!isMermaid) return;
    const trimmed = source.trim();
    if (!trimmed) {
      setSvg("");
      setError("");
      return;
    }
    let active = true;
    const renderId = "ordo-mmd-" + rawId.replace(/[^a-zA-Z0-9]/g, "");
    renderMermaid(renderId, trimmed, dark).then((result) => {
      if (!active) return;
      if (result.svg) {
        setSvg(result.svg);
        setError("");
      } else {
        setSvg("");
        setError(result.error || "Diagram syntax error");
      }
    });
    return () => {
      active = false;
    };
  }, [isMermaid, source, dark, rawId]);

  if (!isMermaid) {
    return (
      <NodeViewWrapper as="pre" className="note-code">
        <NodeViewContent<"code">
          as="code"
          className={language ? `language-${language}` : undefined}
        />
      </NodeViewWrapper>
    );
  }

  const empty = !source.trim();
  const showSource = editing || Boolean(error) || empty;

  return (
    <NodeViewWrapper
      className="note-mermaid"
      data-mermaid-mode={showSource ? "source" : "diagram"}
    >
      <div className="mermaid-bar" contentEditable={false}>
        <span className="eyebrow">Diagram</span>
        <div className="mermaid-actions">
          {error && !editing && (
            <span className="mermaid-note">
              Diagram syntax could not render — showing source
            </span>
          )}
          <button
            type="button"
            className="quiet small"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setEditing((v) => !v)}
          >
            {editing ? "View diagram" : "Edit diagram"}
          </button>
        </div>
      </div>
      {!editing && !empty && !error && (
        <div className="mermaid-stage" contentEditable={false}>
          {svg ? (
            <div
              className="mermaid-canvas"
              dangerouslySetInnerHTML={{ __html: svg }}
            />
          ) : (
            <div className="mermaid-loading">Rendering diagram…</div>
          )}
        </div>
      )}
      <pre
        className={
          showSource ? "mermaid-source" : "mermaid-source mermaid-source-hidden"
        }
      >
        <NodeViewContent<"code"> as="code" className="language-mermaid" />
      </pre>
    </NodeViewWrapper>
  );
}

export const EditorialImage = Image.extend({
  addNodeView() {
    return ReactNodeViewRenderer(FigureView);
  },
}).configure({
  inline: false,
  allowBase64: false,
});

export const DiagramCodeBlock = CodeBlock.extend({
  addNodeView() {
    return ReactNodeViewRenderer(CodeBlockView);
  },
});

const DEFAULT_RECALL_PLACEHOLDER = "Question? — Write the answer here";

function extractRecallQuestion(node: ReactNodeViewProps["node"]): string {
  const parts: string[] = [];
  node.forEach((child) => {
    if (child.isText) {
      const isCitation = child.marks.some(
        (m) =>
          m.type.name === "link" &&
          typeof m.attrs.href === "string" &&
          m.attrs.href.startsWith("/api/v1/citations/"),
      );
      if (!isCitation && child.text) parts.push(child.text);
    } else if (child.type.name === "inlineMath") {
      parts.push(String(child.attrs.latex || ""));
    }
  });
  const raw = parts.join("").replace(/\s+/g, " ").trim();
  if (!raw) return "Click to write a self-check question and answer";

  // Split on em-dash / en-dash / " - " separator used in Q&A self-checks
  const dashSplit = raw.split(/\s+[—–-]\s+/);
  if (dashSplit.length >= 2 && dashSplit[0].trim()) {
    return dashSplit[0].trim();
  }
  // Fallback: split right after the first question mark
  const qIndex = raw.indexOf("?");
  if (qIndex > 0 && qIndex < raw.length - 1) {
    return raw.slice(0, qIndex + 1).trim();
  }
  return raw.length > 110 ? raw.slice(0, 107).trimEnd() + "…" : raw;
}

function RecallToggleView({ node, deleteNode, editor }: ReactNodeViewProps) {
  const initialText = node.textContent.trim();
  const [open, setOpen] = useState(
    () => !initialText || initialText === DEFAULT_RECALL_PLACEHOLDER,
  );
  const question = extractRecallQuestion(node);

  return (
    <NodeViewWrapper
      className={open ? "note-recall open" : "note-recall"}
      data-recall="true"
      data-open={open ? "true" : "false"}
    >
      <div className="note-recall-header" contentEditable={false}>
        <button
          type="button"
          className="note-recall-trigger"
          aria-expanded={open}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="note-recall-chevron" aria-hidden="true">
            {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          </span>
          <span className="note-recall-copy">
            <span className="note-recall-tag">Self-check</span>
            <span className="note-recall-question">{question}</span>
          </span>
          <span className="note-recall-pill">
            {open ? "Hide" : "Reveal"}
          </span>
        </button>
        {editor.isEditable && (
          <button
            type="button"
            className="icon quiet note-recall-remove"
            aria-label="Remove self-check"
            title="Remove self-check"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => deleteNode()}
          >
            <Trash2 size={14} />
          </button>
        )}
      </div>
      <div
        className={
          open ? "note-recall-body" : "note-recall-body note-recall-body-hidden"
        }
      >
        <div className="note-recall-answer-label" contentEditable={false}>
          Question &amp; answer{" "}
          <span>(separate with &ldquo; — &rdquo; to hide the answer when collapsed)</span>
        </div>
        <NodeViewContent className="note-recall-content" />
      </div>
    </NodeViewWrapper>
  );
}

export const RecallToggle = Node.create({
  name: "recallToggle",
  group: "block",
  content: "inline*",
  defining: true,
  parseHTML() {
    return [{ tag: "div[data-recall]" }, { tag: "details[data-recall]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["div", mergeAttributes(HTMLAttributes, { "data-recall": "true" }), 0];
  },
  addNodeView() {
    return ReactNodeViewRenderer(RecallToggleView);
  },
  parseMarkdown(token, helpers) {
    const content = token.tokens?.length
      ? helpers.parseInline(token.tokens)
      : token.text
        ? [{ type: "text", text: token.text }]
        : [];
    return {
      type: "recallToggle",
      content,
    };
  },
  renderMarkdown(node, helpers) {
    return ":::recall\n" + helpers.renderChildren(node.content || []) + "\n:::";
  },
  markdownTokenizer: {
    name: "recallToggle",
    level: "block",
    start: ":::recall",
    tokenize(src, _tokens, lexer) {
      const match = /^:::recall\n([\s\S]*?)\n:::(?:\n|$)/.exec(src);
      if (match) {
        const text = match[1].trim();
        return {
          type: "recallToggle",
          raw: match[0],
          text,
          tokens: lexer.inlineTokens(text),
        };
      }
    },
  },
});
