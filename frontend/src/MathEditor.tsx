import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import katex from "katex";
import { Check, Trash2, X } from "lucide-react";

export type MathMode = "inline" | "block";

export type MathEditorState = {
  mode: MathMode;
  latex: string;
  pos: number | null; // null when inserting a new formula
  anchor: { top: number; left: number };
};

const SNIPPETS: { label: string; insert: string; cursorOffset?: number; title: string }[] = [
  { label: "a/b", insert: "\\frac{}{}", cursorOffset: -3, title: "Fraction" },
  { label: "xⁿ", insert: "^{}", cursorOffset: -1, title: "Superscript" },
  { label: "xᵢ", insert: "_{}", cursorOffset: -1, title: "Subscript" },
  { label: "∑", insert: "\\sum_{i=1}^{n} ", title: "Summation" },
  { label: "∂", insert: "\\partial ", title: "Partial derivative" },
  { label: "∇", insert: "\\nabla ", title: "Gradient / Nabla" },
  { label: "σ", insert: "\\sigma()", cursorOffset: -1, title: "Sigmoid / Sigma" },
  { label: "√", insert: "\\sqrt{}", cursorOffset: -1, title: "Square root" },
  { label: "→", insert: "\\to ", title: "Arrow" },
  { label: "≈", insert: "\\approx ", title: "Approximately equal" },
  { label: "ℝ", insert: "\\mathbb{R}", title: "Real numbers" },
  {
    label: "align",
    insert: "\\begin{aligned}\n  a &= b \\\\\n  c &= d\n\\end{aligned}",
    title: "Multi-line aligned equations",
  },
];

type Props = {
  state: MathEditorState;
  onApply: (latex: string, mode: MathMode) => void;
  onDelete?: () => void;
  onClose: () => void;
};

export default function MathEditor({ state, onApply, onDelete, onClose }: Props) {
  const [latex, setLatex] = useState(state.latex);
  const [mode, setMode] = useState<MathMode>(state.mode);
  const cardRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [coords, setCoords] = useState(state.anchor);

  useEffect(() => {
    setLatex(state.latex);
    setMode(state.mode);
  }, [state]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [state]);

  // Auto-size the LaTeX input
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(180, Math.max(44, el.scrollHeight)) + "px";
  }, [latex, mode]);

  // Clamp floating popover comfortably inside the viewport
  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 14;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = state.anchor.left;
    let top = state.anchor.top + 10;

    if (left + rect.width > vw - pad) {
      left = Math.max(pad, vw - rect.width - pad);
    }
    if (left < pad) left = pad;

    if (top + rect.height > vh - pad) {
      top = Math.max(pad, state.anchor.top - rect.height - 14);
    }
    if (top < pad) top = pad;

    setCoords({ top, left });
  }, [state.anchor, latex, mode]);

  // Close on click outside or Escape
  useEffect(() => {
    function onPointerDown(e: MouseEvent) {
      if (cardRef.current && !cardRef.current.contains(e.target as Node)) {
        onClose();
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  const preview = useMemo(() => {
    const trimmed = latex.trim();
    if (!trimmed) return { html: "", error: "" };
    try {
      const html = katex.renderToString(trimmed, {
        displayMode: mode === "block",
        throwOnError: true,
        strict: false,
      });
      return { html, error: "" };
    } catch (err) {
      const fallbackHtml = katex.renderToString(trimmed, {
        displayMode: mode === "block",
        throwOnError: false,
        strict: false,
      });
      return {
        html: fallbackHtml,
        error: err instanceof Error ? err.message.replace(/^KaTeX parse error:\s*/i, "") : "Invalid LaTeX syntax",
      };
    }
  }, [latex, mode]);

  function insertSnippet(snippet: string, cursorOffset = 0) {
    const el = inputRef.current;
    if (!el) {
      setLatex((v) => v + snippet);
      return;
    }
    const start = el.selectionStart ?? latex.length;
    const end = el.selectionEnd ?? latex.length;
    const next = latex.slice(0, start) + snippet + latex.slice(end);
    setLatex(next);
    requestAnimationFrame(() => {
      el.focus();
      const caret = start + snippet.length + cursorOffset;
      el.setSelectionRange(caret, caret);
    });
  }

  function submit() {
    const trimmed = latex.trim();
    if (!trimmed) return;
    onApply(trimmed, mode);
  }

  return (
    <div
      ref={cardRef}
      className="math-popover"
      role="dialog"
      aria-label={state.pos !== null ? "Edit formula" : "Insert formula"}
      style={{ top: coords.top, left: coords.left }}
    >
      <div className="math-popover-head">
        <div className="math-mode-toggle" role="group" aria-label="Formula display style">
          <button
            type="button"
            className={mode === "inline" ? "active" : ""}
            onClick={() => setMode("inline")}
          >
            Inline <span className="math-token">$</span>
          </button>
          <button
            type="button"
            className={mode === "block" ? "active" : ""}
            onClick={() => setMode("block")}
          >
            Equation block <span className="math-token">$$</span>
          </button>
        </div>
        <button
          type="button"
          className="icon quiet math-close"
          aria-label="Close formula editor"
          onClick={onClose}
        >
          <X size={15} />
        </button>
      </div>

      <div className={`math-preview ${mode === "block" ? "block" : "inline"}`}>
        {latex.trim() ? (
          <div
            className="math-preview-render"
            dangerouslySetInnerHTML={{ __html: preview.html }}
          />
        ) : (
          <span className="math-preview-placeholder">
            Formula preview appears here…
          </span>
        )}
      </div>

      {preview.error && (
        <p className="math-syntax-hint" role="status">
          {preview.error}
        </p>
      )}

      <div className="math-snippets" aria-label="Common LaTeX symbols">
        {SNIPPETS.map((s) => (
          <button
            key={s.label}
            type="button"
            className="math-chip"
            title={s.title}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => insertSnippet(s.insert, s.cursorOffset)}
          >
            {s.label}
          </button>
        ))}
      </div>

      <textarea
        ref={inputRef}
        className="math-input"
        aria-label="LaTeX expression"
        placeholder={
          mode === "block"
            ? "e.g. w^{t+1} = w^t - \\eta \\frac{\\partial L}{\\partial w}"
            : "e.g. \\eta, x_i, \\sigma(w \\cdot c)"
        }
        value={latex}
        rows={mode === "block" ? 3 : 1}
        spellCheck={false}
        onChange={(e) => setLatex(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            if (mode === "inline" && !e.shiftKey) {
              e.preventDefault();
              submit();
            } else if (mode === "block" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              submit();
            }
          }
        }}
      />

      <div className="math-popover-foot">
        <span className="math-shortcut">
          {mode === "inline" ? "Enter to apply" : "⌘/Ctrl + Enter to apply"}
        </span>
        <div className="math-popover-actions">
          {state.pos !== null && onDelete && (
            <button
              type="button"
              className="quiet math-delete"
              aria-label="Delete formula"
              onClick={onDelete}
            >
              <Trash2 size={14} />
            </button>
          )}
          <button type="button" className="quiet small" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="primary small"
            disabled={!latex.trim()}
            onClick={submit}
          >
            <Check size={14} />
            {state.pos !== null ? "Update" : "Insert"}
          </button>
        </div>
      </div>
    </div>
  );
}
