import TaskModel, { taskModel } from "./TaskModel";
import MathEditor, { type MathEditorState, type MathMode } from "./MathEditor";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import { Node, mergeAttributes, type Editor } from "@tiptap/core";
import { NodeSelection } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";
import { TableKit } from "@tiptap/extension-table";
import { DiagramCodeBlock, EditorialImage } from "./NoteBlocks";
import {
  RevisionMarks,
  showRevisionMarks,
  type Revision,
} from "./RevisionMarks";
import { RewritePreview, rewritePreview } from "./RewritePreview";
import { Markdown } from "@tiptap/markdown";
import { BlockMath, InlineMath } from "@tiptap/extension-mathematics";
import "katex/dist/katex.min.css";
import {
  Bold,
  Check,
  ChevronLeft,
  Code,
  Code2,
  Heading2,
  Heading3,
  HelpCircle,
  History,
  Italic,
  List,
  ListOrdered,
  ListTree,
  Minus,
  Quote,
  Sigma,
  SquareFunction,
  Table2,
  Trash2,
  Undo2,
  WandSparkles,
  Workflow,
  X,
} from "lucide-react";
import { api, detailOf, post, runJob, type Job, type Note } from "./api";

const RecallToggle = Node.create({
  name: "recallToggle",
  group: "block",
  content: "inline*",
  defining: true,
  parseHTML() {
    return [{ tag: "details[data-recall]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return [
      "details",
      mergeAttributes(HTMLAttributes, { "data-recall": "true" }),
      ["summary", { contenteditable: "false" }, "Quick self-check"],
      ["div", 0],
    ];
  },
  parseMarkdown(token) {
    return {
      type: "recallToggle",
      content: [{ type: "text", text: token.text || "Recall" }],
    };
  },
  renderMarkdown(node, helpers) {
    return ":::recall\n" + helpers.renderChildren(node.content || []) + "\n:::";
  },
  markdownTokenizer: {
    name: "recallToggle",
    level: "block",
    start: ":::recall",
    tokenize(src) {
      const match = /^:::recall\n([\s\S]*?)\n:::(?:\n|$)/.exec(src);
      if (match) return { type: "recallToggle", raw: match[0], text: match[1] };
    },
  },
});

type SlashItem = {
  id: string;
  label: string;
  hint: string;
  icon: typeof Heading2;
};

const SLASH_ITEMS: SlashItem[] = [
  { id: "block-math", label: "Equation block", hint: "Centered LaTeX formula ($$)", icon: SquareFunction },
  { id: "inline-math", label: "Inline math", hint: "Formula inside a sentence ($)", icon: Sigma },
  { id: "heading2", label: "Section heading", hint: "Large topic divider (H2)", icon: Heading2 },
  { id: "heading3", label: "Subheading", hint: "Sub-concept heading (H3)", icon: Heading3 },
  { id: "callout", label: "Callout", hint: "Key intuition, TL;DR or caveat", icon: Quote },
  { id: "recall", label: "Self-check toggle", hint: "Collapsible recall prompt", icon: HelpCircle },
  { id: "table", label: "Comparison table", hint: "3×3 table with header row", icon: Table2 },
  { id: "diagram", label: "Mermaid diagram", hint: "Flowchart, pipeline or concept map", icon: Workflow },
  { id: "code", label: "Code block", hint: "Monospace code or pseudocode", icon: Code2 },
  { id: "bullet", label: "Bullet list", hint: "Unordered list of points", icon: List },
  { id: "divider", label: "Divider", hint: "Subtle horizontal rule", icon: Minus },
];

type OutlineHeading = {
  level: number;
  text: string;
  pos: number;
};

type Props = {
  note: Note;
  moduleName?: string;
  onNote: (n: Note) => void;
  onBack: () => void;
  onDelete: (id: string) => void;
  onHighlight: (s: string) => void;
  onDirty: (b: boolean) => void;
  onCitation: (id: string) => void;
};

function selectedOffsets(editor: Editor) {
  const { from, to, empty } = editor.state.selection;
  if (empty || "node" in editor.state.selection) return null;
  const prefix = "ORDOLEFT" + crypto.randomUUID().replaceAll("-", "") + "X";
  const suffix = "ORDORIGHT" + crypto.randomUUID().replaceAll("-", "") + "X";
  try {
    const marked = editor.state.tr
      .insertText(suffix, to)
      .insertText(prefix, from).doc;
    const md = editor.markdown!.serialize(marked.toJSON());
    const start = md.indexOf(prefix),
      end = md.indexOf(suffix) - prefix.length;
    if (
      start < 0 ||
      end <= start ||
      md.replace(prefix, "").replace(suffix, "") !== editor.getMarkdown()
    )
      return null;
    return { start, end };
  } catch {
    return null;
  }
}

function extractOutline(editor: Editor | null): OutlineHeading[] {
  if (!editor || editor.isDestroyed) return [];
  const headings: OutlineHeading[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === "heading") {
      const text = node.textContent.trim();
      if (text) {
        headings.push({
          level: Number(node.attrs.level) || 2,
          text,
          pos,
        });
      }
    }
  });
  return headings;
}

function countWords(text: string): number {
  const cleaned = text.trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s+/).length;
}

function anchorForPos(editor: Editor, pos: number): { top: number; left: number } {
  try {
    const coords = editor.view.coordsAtPos(pos);
    return { top: coords.bottom, left: coords.left };
  } catch {
    return { top: 140, left: Math.max(24, window.innerWidth / 2 - 220) };
  }
}

export default function Notes({
  note,
  moduleName,
  onNote,
  onBack,
  onDelete,
  onHighlight,
  onDirty,
  onCitation,
}: Props) {
  const [title, setTitle] = useState(note.title);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [selection, setSelection] = useState(false);
  const [slash, setSlash] = useState<{ top: number; left: number; index: number } | null>(null);
  const [bubblePos, setBubblePos] = useState({ top: 0, left: 0 });
  const [focusedRevision, setFocusedRevision] = useState("");
  const [history, setHistory] = useState<Revision[] | null>(null);
  const [revisionCount, setRevisionCount] = useState(0);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [outline, setOutline] = useState<OutlineHeading[]>([]);
  const [wordCount, setWordCount] = useState(0);
  const [toolbarTick, setToolbarTick] = useState(0);
  const [job, setJob] = useState<Job | null>(null);
  const [mathEditor, setMathEditor] = useState<MathEditorState | null>(null);

  const at = useRef(note.version);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const editorRef = useRef<Editor | null>(null);
  const handlers = useRef({ onDirty, onHighlight, onCitation });
  handlers.current = { onDirty, onHighlight, onCitation };

  const openMathAt = useCallback((mode: MathMode, latex: string, pos: number | null) => {
    const ed = editorRef.current;
    if (!ed || ed.isDestroyed || busyRef.current) return;
    const anchorPos = pos ?? ed.state.selection.from;
    setSlash(null);
    setMathEditor({
      mode,
      latex,
      pos,
      anchor: anchorForPos(ed, anchorPos),
    });
  }, []);

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        link: { openOnClick: false },
        codeBlock: false,
      }),
      DiagramCodeBlock,
      EditorialImage,
      TableKit.configure({
        table: {
          resizable: false,
          renderWrapper: true,
        },
      }),
      BlockMath.configure({
        katexOptions: { displayMode: true, throwOnError: false, strict: false },
        onClick: (node, pos) => {
          openMathAt("block", String(node.attrs.latex || ""), pos);
        },
      }),
      InlineMath.configure({
        katexOptions: { displayMode: false, throwOnError: false, strict: false },
        onClick: (node, pos) => {
          openMathAt("inline", String(node.attrs.latex || ""), pos);
        },
      }),
      RecallToggle,
      Markdown,
      RewritePreview,
      RevisionMarks,
    ],
    content: note.markdown,
    contentType: "markdown",
    editorProps: {
      attributes: {
        "aria-label": "Note body",
        role: "textbox",
        "aria-multiline": "true",
      },
      handleClick: (_view, _pos, event) => {
        const href =
          (event.target as Element).closest("a")?.getAttribute("href") || "";
        const id = href.match(/^\/api\/v1\/citations\/([\w-]+)$/)?.[1];
        if (id) {
          event.preventDefault();
          handlers.current.onCitation(id);
          return true;
        }
        return false;
      },
      handleKeyDown: (view, event) => {
        if (event.key === "Enter" && view.state.selection instanceof NodeSelection) {
          const selectedNode = view.state.selection.node;
          if (selectedNode.type.name === "inlineMath" || selectedNode.type.name === "blockMath") {
            event.preventDefault();
            openMathAt(
              selectedNode.type.name === "blockMath" ? "block" : "inline",
              String(selectedNode.attrs.latex || ""),
              view.state.selection.from,
            );
            return true;
          }
        }
        return false;
      },
    },
    onCreate: ({ editor: e }) => {
      editorRef.current = e;
      setOutline(extractOutline(e));
      setWordCount(countWords(e.state.doc.textContent));
    },
    onUpdate: ({ editor: e }) => {
      setDirty(true);
      handlers.current.onDirty(true);
      setOutline(extractOutline(e));
      setWordCount(countWords(e.state.doc.textContent));
    },
    onSelectionUpdate: ({ editor: e }) => {
      const { from, to } = e.state.selection;
      const hasTextSelection = from !== to && !("node" in e.state.selection);
      setSelection(hasTextSelection);
      setToolbarTick((t) => t + 1);
      if (hasTextSelection) {
        handlers.current.onHighlight(e.state.doc.textBetween(from, to, " "));
      }
    },
  });

  editorRef.current = editor;

  // Keep auto-sized title textarea cleanly fitted
  useEffect(() => {
    const el = titleRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = el.scrollHeight + "px";
  }, [title]);

  useEffect(() => {
    if (editor && note.version !== at.current) {
      if (dirty) {
        setError(
          "A newer revision is available. Copy your edits before reloading.",
        );
        return;
      }
      editor.commands.setContent(note.markdown, {
        contentType: "markdown",
        emitUpdate: false,
      });
      setTitle(note.title);
      at.current = note.version;
      setOutline(extractOutline(editor));
      setWordCount(countWords(editor.state.doc.textContent));
    }
  }, [editor, note, dirty]);

  useEffect(() => {
    if (!editor) return;
    let current = true;
    api<Revision[]>("/notes/" + note.id + "/revisions")
      .then((rows) => {
        if (!current || editor.isDestroyed) return;
        setRevisionCount(rows.filter((r) => r.kind === "simplify" && !r.reverted_at).length);
        showRevisionMarks(editor, note.markdown, rows, (id) => {
          setHistory(rows);
          setFocusedRevision(id);
        });
      })
      .catch((e) => {
        if (current) setError(detailOf(e));
      });
    return () => {
      current = false;
    };
  }, [editor, note.id, note.version, note.markdown]);

  useEffect(() => {
    if (!selection || !editor) return;
    function position() {
      if (!editor || editor.isDestroyed) return;
      const { from, to } = editor.state.selection;
      const start = editor.view.coordsAtPos(from);
      const end = editor.view.coordsAtPos(to);
      const mid = (start.left + end.left) / 2;
      setBubblePos({
        top: Math.max(8, start.top - 48),
        left: Math.max(10, Math.min(window.innerWidth - 330, mid - 140)),
      });
    }
    position();
    window.addEventListener("scroll", position, true);
    window.addEventListener("resize", position);
    return () => {
      window.removeEventListener("scroll", position, true);
      window.removeEventListener("resize", position);
    };
  }, [editor, selection]);

  useEffect(
    () => () => {
      handlers.current.onDirty(false);
      handlers.current.onHighlight("");
    },
    [],
  );

  useEffect(() => {
    editor?.setEditable(!busy, false);
  }, [editor, busy]);

  function accepted(n: Note) {
    at.current = n.version;
    setDirty(false);
    onDirty(false);
    setTitle(n.title);
    editor?.commands.setContent(n.markdown, {
      contentType: "markdown",
      emitUpdate: false,
    });
    if (editor && !editor.isDestroyed) {
      setOutline(extractOutline(editor));
      setWordCount(countWords(editor.state.doc.textContent));
    }
    onNote(n);
  }

  const save = useCallback(
    async (canonical = false) => {
      if (!editor) return note;
      const markdown = editor.getMarkdown();
      if (!dirty && (!canonical || markdown === note.markdown)) return note;
      const updated = await api<Note>("/notes/" + note.id, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, markdown, version: at.current }),
      });
      accepted(updated);
      return updated;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editor, note, dirty, title],
  );

  // Cmd+S / Ctrl+S keyboard save shortcut
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (dirty && !busyRef.current) {
          action(async () => {
            await save();
          });
        }
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dirty, save]);

  // Dismiss slash menu on outside click
  useEffect(() => {
    if (!slash) return;
    function dismiss(e: MouseEvent) {
      if (!(e.target as Element).closest(".slash-menu")) {
        setSlash(null);
      }
    }
    document.addEventListener("mousedown", dismiss);
    return () => document.removeEventListener("mousedown", dismiss);
  }, [slash]);

  async function action(fn: () => Promise<void>) {
    setError("");
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(detailOf(e));
    } finally {
      setBusy(false);
      if (editor && !editor.isDestroyed)
        editor.view.dispatch(editor.state.tr.setMeta(rewritePreview, null));
      setJob(null);
    }
  }

  async function simplify(preset: string) {
    if (!editor) return;
    const { from, to } = editor.state.selection;
    const offsets = selectedOffsets(editor);
    if (!offsets) {
      setError("Select text inside the passage you want to rewrite.");
      return;
    }
    await action(async () => {
      const saved = await save(true);
      const pending = await post<Job>("/notes/" + note.id + "/simplify", {
        ...offsets,
        model: taskModel("simplify"),
        preset,
        version: saved.version,
      });
      setJob(pending);
      let partial = "";
      const showPreview = () => {
        if (!editor.isDestroyed)
          editor.view.dispatch(
            editor.state.tr.setMeta(rewritePreview, {
              from,
              to,
              text: partial,
            }),
          );
      };
      showPreview();
      const result = await runJob<{ note: Note }>(pending, (s) => {
        partial += s;
        showPreview();
      });
      accepted(result.note);
      const rows = await api<Revision[]>("/notes/" + note.id + "/revisions");
      setHistory(rows);
      setRevisionCount(rows.filter((r) => r.kind === "simplify" && !r.reverted_at).length);
    });
  }

  function applyMath(latex: string, nextMode: MathMode) {
    if (!editor || !mathEditor) return;
    const { pos, mode: prevMode } = mathEditor;

    if (pos === null) {
      const { from, to, empty } = editor.state.selection;
      if (nextMode === "block") {
        if (!empty) {
          editor
            .chain()
            .focus()
            .deleteRange({ from, to })
            .insertBlockMath({ latex })
            .run();
        } else {
          editor.chain().focus().insertBlockMath({ latex }).run();
        }
      } else {
        if (!empty) {
          editor
            .chain()
            .focus()
            .deleteRange({ from, to })
            .insertInlineMath({ latex })
            .run();
        } else {
          editor.chain().focus().insertInlineMath({ latex }).run();
        }
      }
      setMathEditor(null);
      return;
    }

    const existing = editor.state.doc.nodeAt(pos);
    if (!existing) {
      setMathEditor(null);
      return;
    }

    if (prevMode === nextMode) {
      if (nextMode === "block") {
        editor.chain().focus().updateBlockMath({ pos, latex }).run();
      } else {
        editor.chain().focus().updateInlineMath({ pos, latex }).run();
      }
    } else if (prevMode === "inline" && nextMode === "block") {
      const $pos = editor.state.doc.resolve(pos);
      const parent = $pos.parent;
      const isSoleChild =
        parent.type.name === "paragraph" && parent.childCount === 1;
      if (isSoleChild) {
        editor
          .chain()
          .focus()
          .deleteRange({ from: $pos.before(), to: $pos.after() })
          .insertContentAt($pos.before(), { type: "blockMath", attrs: { latex } })
          .run();
      } else {
        editor
          .chain()
          .focus()
          .deleteRange({ from: pos, to: pos + existing.nodeSize })
          .insertContent({ type: "blockMath", attrs: { latex } })
          .run();
      }
    } else {
      // block -> inline
      editor
        .chain()
        .focus()
        .deleteRange({ from: pos, to: pos + existing.nodeSize })
        .insertContentAt(pos, {
          type: "paragraph",
          content: [{ type: "inlineMath", attrs: { latex } }],
        })
        .run();
    }
    setMathEditor(null);
  }

  function deleteMath() {
    if (!editor || !mathEditor || mathEditor.pos === null) return;
    if (mathEditor.mode === "block") {
      editor.chain().focus().deleteBlockMath({ pos: mathEditor.pos }).run();
    } else {
      editor.chain().focus().deleteInlineMath({ pos: mathEditor.pos }).run();
    }
    setMathEditor(null);
  }

  function insertBlock(kind: string) {
    if (!editor) return;
    setSlash(null);
    if (kind === "inline-math") {
      const { from, to, empty } = editor.state.selection;
      const selectedText = empty ? "" : editor.state.doc.textBetween(from, to, " ").trim();
      openMathAt("inline", selectedText, null);
      return;
    }
    if (kind === "block-math") {
      const { from, to, empty } = editor.state.selection;
      const selectedText = empty ? "" : editor.state.doc.textBetween(from, to, " ").trim();
      openMathAt("block", selectedText, null);
      return;
    }
    const chain = editor.chain().focus();
    if (kind === "heading2") chain.toggleHeading({ level: 2 }).run();
    if (kind === "heading3") chain.toggleHeading({ level: 3 }).run();
    if (kind === "callout") chain.toggleBlockquote().run();
    if (kind === "bullet") chain.toggleBulletList().run();
    if (kind === "ordered") chain.toggleOrderedList().run();
    if (kind === "divider") chain.setHorizontalRule().run();
    if (kind === "table")
      chain.insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
    if (kind === "diagram")
      chain
        .insertContent({
          type: "codeBlock",
          attrs: { language: "mermaid" },
          content: [
            {
              type: "text",
              text: 'flowchart LR\n  A["Input"] --> B["Process"] --> C["Outcome"]',
            },
          ],
        })
        .run();
    if (kind === "code") chain.toggleCodeBlock().run();
    if (kind === "recall")
      chain
        .insertContent({
          type: "recallToggle",
          content: [{ type: "text", text: "Question? — Write the answer here" }],
        })
        .run();
  }

  function jumpToHeading(pos: number) {
    if (!editor || editor.isDestroyed) return;
    editor.chain().focus().setTextSelection(pos + 1).run();
    const dom = editor.view.nodeDOM(pos);
    if (dom instanceof HTMLElement) {
      dom.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }

  const readMinutes = useMemo(() => Math.max(1, Math.round(wordCount / 220)), [wordCount]);

  // Keep toolbar active state reactive via toolbarTick
  void toolbarTick;

  return (
    <div className={outlineOpen && outline.length > 0 ? "note-layout with-outline" : "note-layout"}>
      <article className="note-studio">
        <header className="note-topbar">
          <div className="note-topbar-left">
            <button
              type="button"
              className="quiet small note-back"
              onClick={onBack}
            >
              <ChevronLeft size={15} />
              All notes
            </button>
            {moduleName && <span className="note-meta-pill">{moduleName}</span>}
            {wordCount > 0 && (
              <span className="note-stats">
                {wordCount} {wordCount === 1 ? "word" : "words"} · {readMinutes} min read
              </span>
            )}
          </div>
          <div className="note-topbar-right">
            {outline.length > 0 && (
              <button
                type="button"
                className={outlineOpen ? "quiet small active-toggle" : "quiet small"}
                aria-pressed={outlineOpen}
                onClick={() => setOutlineOpen((v) => !v)}
                title="Toggle section outline"
              >
                <ListTree size={15} />
                Outline
              </button>
            )}
            <button
              type="button"
              className={history ? "quiet small active-toggle" : "quiet small"}
              disabled={busy}
              onClick={() =>
                action(async () => {
                  if (history) {
                    setHistory(null);
                  } else {
                    const rows = await api<Revision[]>("/notes/" + note.id + "/revisions");
                    setHistory(rows);
                    setRevisionCount(rows.filter((r) => r.kind === "simplify" && !r.reverted_at).length);
                  }
                })
              }
            >
              <History size={15} />
              Revisions
              {revisionCount > 0 && (
                <span className="note-badge">{revisionCount}</span>
              )}
            </button>
            <button
              type="button"
              className={dirty ? "primary small" : "quiet small note-saved"}
              disabled={!dirty || busy}
              title="Save changes (⌘S)"
              onClick={() =>
                action(async () => {
                  await save();
                })
              }
            >
              <Check size={14} />
              {dirty ? "Save changes" : "Saved"}
            </button>
            <button
              type="button"
              className="icon quiet note-delete"
              aria-label="Delete note"
              title="Delete note"
              disabled={busy}
              onClick={() => {
                if (window.confirm(`Delete "${title || "this note"}"?`)) {
                  onDelete(note.id);
                }
              }}
            >
              <Trash2 size={15} />
            </button>
          </div>
        </header>

        <div className="note-toolbar" role="toolbar" aria-label="Note formatting and study blocks">
          <div className="note-toolbar-group">
            <button
              type="button"
              className={editor?.isActive("heading", { level: 2 }) ? "tb-btn active" : "tb-btn"}
              title="Section heading (H2)"
              aria-label="Heading 2"
              disabled={busy}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insertBlock("heading2")}
            >
              <Heading2 size={15} />
            </button>
            <button
              type="button"
              className={editor?.isActive("heading", { level: 3 }) ? "tb-btn active" : "tb-btn"}
              title="Subheading (H3)"
              aria-label="Heading 3"
              disabled={busy}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insertBlock("heading3")}
            >
              <Heading3 size={15} />
            </button>
            <button
              type="button"
              className={editor?.isActive("bold") ? "tb-btn active" : "tb-btn"}
              title="Bold (⌘B)"
              aria-label="Bold"
              disabled={busy}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => editor?.chain().focus().toggleBold().run()}
            >
              <Bold size={15} />
            </button>
            <button
              type="button"
              className={editor?.isActive("italic") ? "tb-btn active" : "tb-btn"}
              title="Italic (⌘I)"
              aria-label="Italic"
              disabled={busy}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => editor?.chain().focus().toggleItalic().run()}
            >
              <Italic size={15} />
            </button>
            <button
              type="button"
              className={editor?.isActive("code") ? "tb-btn active" : "tb-btn"}
              title="Inline code"
              aria-label="Inline code"
              disabled={busy}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => editor?.chain().focus().toggleCode().run()}
            >
              <Code size={15} />
            </button>
            <button
              type="button"
              className={editor?.isActive("bulletList") ? "tb-btn active" : "tb-btn"}
              title="Bullet list"
              aria-label="Bullet list"
              disabled={busy}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insertBlock("bullet")}
            >
              <List size={15} />
            </button>
            <button
              type="button"
              className={editor?.isActive("orderedList") ? "tb-btn active" : "tb-btn"}
              title="Numbered list"
              aria-label="Numbered list"
              disabled={busy}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insertBlock("ordered")}
            >
              <ListOrdered size={15} />
            </button>
            <button
              type="button"
              className={editor?.isActive("blockquote") ? "tb-btn active" : "tb-btn"}
              title="Callout quote"
              aria-label="Callout"
              disabled={busy}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insertBlock("callout")}
            >
              <Quote size={15} />
            </button>
          </div>

          <span className="tb-divider" aria-hidden="true" />

          <div className="note-toolbar-group">
            <button
              type="button"
              className="tb-btn tb-btn-labeled"
              title="Insert inline LaTeX formula ($)"
              aria-label="Insert inline math"
              disabled={busy}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insertBlock("inline-math")}
            >
              <Sigma size={14} />
              <span>Math</span>
            </button>
            <button
              type="button"
              className="tb-btn tb-btn-labeled"
              title="Insert display equation block ($$)"
              aria-label="Insert equation block"
              disabled={busy}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insertBlock("block-math")}
            >
              <SquareFunction size={14} />
              <span>Equation</span>
            </button>
            <button
              type="button"
              className="tb-btn"
              title="Insert self-check recall toggle"
              aria-label="Insert recall toggle"
              disabled={busy}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insertBlock("recall")}
            >
              <HelpCircle size={15} />
            </button>
            <button
              type="button"
              className="tb-btn"
              title="Insert comparison table"
              aria-label="Insert table"
              disabled={busy}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insertBlock("table")}
            >
              <Table2 size={15} />
            </button>
            <button
              type="button"
              className="tb-btn"
              title="Insert Mermaid diagram"
              aria-label="Insert diagram"
              disabled={busy}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insertBlock("diagram")}
            >
              <Workflow size={15} />
            </button>
          </div>

          <div className="note-toolbar-model">
            <TaskModel task="simplify" disabled={busy} />
          </div>
        </div>

        <div className="note-canvas">
          <textarea
            ref={titleRef}
            className="note-title"
            aria-label="Note title"
            placeholder="Untitled study note"
            rows={1}
            value={title}
            disabled={busy}
            onChange={(e) => {
              setTitle(e.target.value);
              setDirty(true);
              onDirty(true);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                editor?.commands.focus("start");
              }
            }}
          />

          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}

          {job && (
            <div className="stream-preview" aria-live="polite">
              <span>
                <WandSparkles size={14} /> Simplifying passage…
              </span>
              <button
                type="button"
                className="quiet small"
                onClick={() => post("/jobs/" + job.job_id + "/cancel", {})}
              >
                Cancel
              </button>
            </div>
          )}

          <div
            className="note-body-wrap"
            onKeyDown={(e) => {
              if (slash) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSlash((s) =>
                    s ? { ...s, index: (s.index + 1) % SLASH_ITEMS.length } : null,
                  );
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSlash((s) =>
                    s
                      ? {
                          ...s,
                          index: (s.index - 1 + SLASH_ITEMS.length) % SLASH_ITEMS.length,
                        }
                      : null,
                  );
                  return;
                }
                if (e.key === "Enter") {
                  e.preventDefault();
                  insertBlock(SLASH_ITEMS[slash.index].id);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setSlash(null);
                  return;
                }
              }
              if (
                e.key === "/" &&
                editor &&
                editor.state.selection.$from.parent.textContent === ""
              ) {
                e.preventDefault();
                const pos = anchorForPos(editor, editor.state.selection.from);
                setSlash({
                  top: Math.min(window.innerHeight - 320, Math.max(12, pos.top + 6)),
                  left: Math.min(window.innerWidth - 290, Math.max(12, pos.left)),
                  index: 0,
                });
              }
            }}
          >
            <EditorContent editor={editor} />
          </div>

          <p className="note-foot-hint">
            Type <kbd>/</kbd> on an empty line for blocks · Click any formula to edit LaTeX · Select text to simplify
          </p>
        </div>

        {selection && !mathEditor && (
          <div className="selection-bubble" style={bubblePos} role="toolbar" aria-label="Selection actions">
            <button
              type="button"
              className={editor?.isActive("bold") ? "bubble-btn active" : "bubble-btn"}
              title="Bold"
              aria-label="Bold selection"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => editor?.chain().focus().toggleBold().run()}
            >
              <Bold size={13} />
            </button>
            <button
              type="button"
              className={editor?.isActive("italic") ? "bubble-btn active" : "bubble-btn"}
              title="Italic"
              aria-label="Italic selection"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => editor?.chain().focus().toggleItalic().run()}
            >
              <Italic size={13} />
            </button>
            <button
              type="button"
              className={editor?.isActive("code") ? "bubble-btn active" : "bubble-btn"}
              title="Code"
              aria-label="Code selection"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => editor?.chain().focus().toggleCode().run()}
            >
              <Code size={13} />
            </button>
            <button
              type="button"
              className="bubble-btn"
              title="Convert selection to LaTeX formula"
              aria-label="Convert to formula"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insertBlock("inline-math")}
            >
              <Sigma size={13} />
            </button>
            <span className="bubble-sep" aria-hidden="true" />
            <label className="simplify-select">
              <WandSparkles size={13} />
              <select
                aria-label="Simplify selection"
                value=""
                disabled={busy}
                onChange={(e) => simplify(e.target.value)}
              >
                <option value="" disabled>
                  Simplify…
                </option>
                {Object.entries({
                  simplify: "Simplify",
                  analogy: "Analogy",
                  example: "Concrete example",
                  "step-by-step": "Step by step",
                  shorter: "Shorter",
                }).map(([v, s]) => (
                  <option key={v} value={v}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}

        {slash && (
          <div
            className="slash-menu"
            role="menu"
            aria-label="Insert block"
            style={{ top: slash.top, left: slash.left }}
          >
            <div className="slash-menu-head">Insert block</div>
            {SLASH_ITEMS.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                className={idx === slash.index ? "slash-item active" : "slash-item"}
                onMouseEnter={() => setSlash((s) => (s ? { ...s, index: idx } : null))}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => insertBlock(item.id)}
              >
                <span className="slash-item-icon">
                  <item.icon size={15} />
                </span>
                <span className="slash-item-copy">
                  <strong>{item.label}</strong>
                  <small>{item.hint}</small>
                </span>
              </button>
            ))}
          </div>
        )}

        {mathEditor && (
          <MathEditor
            state={mathEditor}
            onApply={applyMath}
            onDelete={mathEditor.pos !== null ? deleteMath : undefined}
            onClose={() => setMathEditor(null)}
          />
        )}

        {history && (
          <aside className="revisions" aria-label="Simplification revisions">
            <div className="row revisions-head">
              <div>
                <h3>Revisions</h3>
                <span className="muted">Inspect or revert simplified passages</span>
              </div>
              <button
                type="button"
                className="icon quiet"
                aria-label="Close revisions"
                onClick={() => setHistory(null)}
              >
                <X size={16} />
              </button>
            </div>
            {history.filter((r) => r.kind === "simplify").length === 0 && (
              <p className="muted">Simplified passages appear here.</p>
            )}
            {history
              .filter((r) => r.kind === "simplify")
              .map((r) => (
                <details
                  key={r.id}
                  className="revision-card"
                  open={focusedRevision === r.id || undefined}
                >
                  <summary>Simplified · View original</summary>
                  <p className="revision-original">{r.original}</p>
                  {!r.reverted_at && (
                    <button
                      type="button"
                      className="small"
                      disabled={busy || dirty || r.start === null}
                      onClick={() =>
                        action(async () => {
                          const v = await post<{ note: Note }>(
                            "/notes/" +
                              note.id +
                              "/revisions/" +
                              r.id +
                              "/revert",
                            { version: at.current },
                          );
                          accepted(v.note);
                          const rows = await api<Revision[]>("/notes/" + note.id + "/revisions");
                          setHistory(rows);
                          setRevisionCount(
                            rows.filter((x) => x.kind === "simplify" && !x.reverted_at).length,
                          );
                        })
                      }
                    >
                      <Undo2 size={14} />
                      Revert
                    </button>
                  )}
                </details>
              ))}
          </aside>
        )}
      </article>

      {outlineOpen && outline.length > 0 && (
        <aside className="note-outline" aria-label="Document outline">
          <div className="note-outline-head">
            <span className="eyebrow">Outline</span>
            <button
              type="button"
              className="icon quiet"
              aria-label="Close outline"
              onClick={() => setOutlineOpen(false)}
            >
              <X size={14} />
            </button>
          </div>
          <nav>
            {outline.map((h, i) => (
              <button
                key={`${h.pos}-${i}`}
                type="button"
                className={`outline-link level-${Math.min(3, Math.max(1, h.level))}`}
                onClick={() => jumpToHeading(h.pos)}
              >
                {h.text}
              </button>
            ))}
          </nav>
        </aside>
      )}
    </div>
  );
}
