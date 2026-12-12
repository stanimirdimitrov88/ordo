import TaskModel, { taskModel } from "./TaskModel";
import { useEffect, useRef, useState } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import { Node, mergeAttributes, type Editor } from "@tiptap/core";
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
import { Mathematics } from "@tiptap/extension-mathematics";
import "katex/dist/katex.min.css";
import { Check, ChevronDown, History, Undo2, WandSparkles } from "lucide-react";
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
      ["summary", { contenteditable: "false" }, "Recall prompt"],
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
type Props = {
  note: Note;
  onNote: (n: Note) => void;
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
export default function Notes({
  note,
  onNote,
  onHighlight,
  onDirty,
  onCitation,
}: Props) {
  const [title, setTitle] = useState(note.title),
    [dirty, setDirty] = useState(false),
    [busy, setBusy] = useState(false);
  const [error, setError] = useState(""),
    [selection, setSelection] = useState(false),
    [menu, setMenu] = useState(false);
  const [location, setLocation] = useState({ top: 0, left: 0 }),
    [focusedRevision, setFocusedRevision] = useState("");
  const [history, setHistory] = useState<Revision[] | null>(null),
    [job, setJob] = useState<Job | null>(null);
  const at = useRef(note.version),
    handlers = useRef({ onDirty, onHighlight, onCitation });
  handlers.current = { onDirty, onHighlight, onCitation };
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
      Mathematics,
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
    },
    onUpdate: () => {
      setDirty(true);
      handlers.current.onDirty(true);
    },
    onSelectionUpdate: ({ editor: e }) => {
      const { from, to } = e.state.selection;
      const hasTextSelection = from !== to && !("node" in e.state.selection);
      setSelection(hasTextSelection);
      if (hasTextSelection)
        handlers.current.onHighlight(e.state.doc.textBetween(from, to, " "));
    },
  });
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
    }
  }, [editor, note, dirty]);
  useEffect(() => {
    if (!editor) return;
    let current = true;
    api<Revision[]>("/notes/" + note.id + "/revisions")
      .then((rows) => {
        if (!current || editor.isDestroyed) return;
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
      const { top, left } = editor.view.coordsAtPos(
        editor.state.selection.from,
      );
      setLocation({
        top: Math.max(3, top - 40),
        left: Math.max(5, Math.min(window.innerWidth - 180, left)),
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
    onNote(n);
  }
  async function save(canonical = false) {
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
  }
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
      setHistory(await api<Revision[]>("/notes/" + note.id + "/revisions"));
    });
  }
  function block(kind: string) {
    if (!editor) return;
    const chain = editor.chain().focus();
    if (kind === "heading") chain.toggleHeading({ level: 2 }).run();
    if (kind === "callout") chain.toggleBlockquote().run();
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
    if (kind === "math") {
      const formula = window.prompt("LaTeX expression");
      if (formula)
        chain
          .insertContent({ type: "inlineMath", attrs: { latex: formula } })
          .run();
    }
    setMenu(false);
  }
  return (
    <article className="paper">
      <div className="paper-tools">
        <span className="eyebrow">Study note</span>
        <div>
          <button
            className="quiet"
            disabled={busy}
            onClick={() =>
              action(async () =>
                setHistory(
                  history
                    ? null
                    : await api<Revision[]>("/notes/" + note.id + "/revisions"),
                ),
              )
            }
          >
            <History size={15} /> Revisions
          </button>
          <button
            className="small"
            disabled={!dirty || busy}
            onClick={() =>
              action(async () => {
                await save();
              })
            }
          >
            <Check size={15} />
            {dirty ? "Save changes" : "Saved"}
          </button>
        </div>
      </div>
      <input
        className="note-title"
        aria-label="Note title"
        value={title}
        disabled={busy}
        onChange={(e) => {
          setTitle(e.target.value);
          setDirty(true);
          onDirty(true);
        }}
      />
      <div className="editorbar">
        <button
          className="quiet"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => setMenu(!menu)}
        >
          Insert block <ChevronDown size={13} />
        </button>
        <TaskModel task="simplify" disabled={busy} />
        {selection && (
          <label className="simplify" style={location}>
            <WandSparkles size={14} />
            <select
              aria-label="Simplify selection"
              value=""
              disabled={busy}
              onChange={(e) => simplify(e.target.value)}
            >
              <option value="" disabled>
                Simplify selection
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
        )}
      </div>
      {menu && (
        <div className="inline-menu">
          {["heading", "callout", "table", "diagram", "recall", "math", "code"].map((k) => (
            <button
              key={k}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => block(k)}
            >
              {k}
            </button>
          ))}
        </div>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <div
        onKeyDown={(e) => {
          if (
            e.key === "/" &&
            editor?.state.selection.$from.parent.textContent === ""
          ) {
            e.preventDefault();
            setMenu(true);
          }
        }}
      >
        <EditorContent editor={editor} />
      </div>
      {job && (
        <div className="stream-preview" aria-live="polite">
          <strong>Simplifying passage</strong>
          <button
            className="quiet"
            onClick={() => post("/jobs/" + job.job_id + "/cancel", {})}
          >
            Cancel
          </button>
        </div>
      )}
      {history && (
        <aside className="revisions">
          <h3>Revisions</h3>
          {history.filter((r) => r.kind === "simplify").length === 0 && (
            <p className="muted">Simplified passages appear here.</p>
          )}
          {history
            .filter((r) => r.kind === "simplify")
            .map((r) => (
              <details key={r.id} open={focusedRevision === r.id || undefined}>
                <summary>Simplified · View original</summary>
                <p>{r.original}</p>
                {!r.reverted_at && (
                  <button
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
                        setHistory(
                          await api("/notes/" + note.id + "/revisions"),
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
  );
}
