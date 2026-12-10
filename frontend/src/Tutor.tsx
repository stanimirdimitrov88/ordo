import TaskModel, { taskModel } from "./TaskModel";
import { useEffect, useRef, useState } from "react";
import {
  ArrowUp,
  ArrowLeftRight,
  PanelRightClose,
  Pin,
  Layers,
} from "lucide-react";
import {
  api,
  detailOf,
  post,
  runJob,
  type Job,
  type Note,
  type Message,
} from "./api";
type Mode = "direct" | "socratic";
export default function Tutor({
  spaceId,
  note,
  highlight,
  onNote,
  onCitation,
  onClose,
  dirty,
}: {
  spaceId: string;
  note: Note | null;
  highlight: string;
  onNote: (n: Note) => void;
  onCitation: (id: string) => void;
  onClose: () => void;
  dirty: boolean;
}) {
  const [mode, setMode] = useState<Mode>("direct"),
    [messages, setMessages] = useState<Message[]>([]),
    [text, setText] = useState(""),
    [delta, setDelta] = useState("");
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [reload, setReload] = useState(0),
    [job, setJob] = useState<Job | null>(null);
  const bottom = useRef<HTMLDivElement>(null),
    base = "/spaces/" + spaceId + "/chat/";
  useEffect(() => {
    let valid = true;
    setMessages([]);
    api<{ messages: Message[] }>(base + mode)
      .then((v) => {
        if (valid) setMessages(v.messages);
      })
      .catch((e) => {
        if (valid) setError(detailOf(e));
      });
    return () => {
      valid = false;
    };
  }, [base, mode, reload]);
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "nearest" });
  }, [messages, delta]);
  async function act(fn: () => Promise<void>) {
    setError("");
    setNotice("");
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(detailOf(e));
    } finally {
      setBusy(false);
      setDelta("");
      setJob(null);
    }
  }
  const actions = (m: Message) => (
    <div className="message-actions">
      <button
        title="Pin to current note"
        disabled={!note || dirty || busy}
        onClick={() =>
          act(async () => {
            const r = await post<Note | { note: Note }>(
              "/notes/" + note!.id + "/pin",
              { message_id: m.id, version: note!.version },
            );
            onNote("note" in r ? r.note : r);
            setNotice("Pinned to your note.");
          })
        }
      >
        <Pin size={14} />
      </button>
      <button
        title="Turn into flashcard"
        disabled={busy}
        onClick={() =>
          act(async () => {
            const j = await post<Job>(
              "/spaces/" + spaceId + "/recall/generate",
              {
                formats: ["qa"],
                message_id: m.id,
                model: taskModel("practice"),
              },
            );
            setJob(j);
            await runJob(j);
            setNotice("Flashcard added to Recall.");
          })
        }
      >
        <Layers size={14} />
      </button>
      <button
        title="Hand off to other tutor"
        disabled={busy}
        onClick={() =>
          act(async () => {
            const target = mode === "direct" ? "socratic" : "direct";
            const res = await post<Job | object>(base + target + "/handoff", {
              model: taskModel(target),
              message_id: m.id,
              note_id: note?.id,
              highlight,
            });
            if ("job_id" in res) {
              setJob(res as Job);
              await runJob(res as Job);
            }
            setMode(target);
            setReload((v) => v + 1);
          })
        }
      >
        <ArrowLeftRight size={14} />
      </button>
    </div>
  );
  return (
    <aside className="tutor">
      <div className="row">
        <h2>Tutor</h2>
        <button className="icon" aria-label="Close tutor" onClick={onClose}>
          <PanelRightClose size={17} />
        </button>
      </div>
      <div className="tabs">
        {(["direct", "socratic"] as Mode[]).map((m) => (
          <button
            key={m}
            className={m === mode ? "selected" : ""}
            disabled={busy}
            onClick={() => {
              setMode(m);
              setError("");
              setNotice("");
            }}
          >
            {m === "direct" ? "Direct" : "Socratic"}
          </button>
        ))}
      </div>
      <TaskModel task={mode} disabled={busy} />
      <div className="thread">
        {!messages.length && !busy && (
          <p className="muted">
            {mode === "direct"
              ? "Ask a question about your sources or a selected passage."
              : "Work through a concept one question at a time."}
          </p>
        )}
        {messages.map((m) => (
          <div className={"message " + m.role} key={m.id}>
            <b>
              {m.role === "user"
                ? "You"
                : mode === "direct"
                  ? "Direct tutor"
                  : "Socratic tutor"}
            </b>
            <p>
              {m.content
                .split(/(\[[^\]]+\]\(\/api\/v1\/citations\/[\w-]+\))/g)
                .map((part, i) => {
                  const a = part.match(
                    /^\[([^\]]+)\]\(\/api\/v1\/citations\/([\w-]+)\)$/,
                  );
                  return a ? (
                    <button
                      key={i}
                      className="citation"
                      onClick={() => onCitation(a[2])}
                    >
                      {a[1]}
                    </button>
                  ) : (
                    part
                  );
                })}
            </p>
            {m.citations
              ?.filter(
                (c) => !m.content.includes("/api/v1/citations/" + c.id + ")"),
              )
              .map((c) => (
                <button
                  className="citation"
                  key={c.id}
                  onClick={() => onCitation(c.id)}
                >
                  {c.label}
                </button>
              ))}
            {m.role === "assistant" && actions(m)}
          </div>
        ))}
        {busy && (
          <p className="message live" aria-live="polite">
            {delta || "Working…"}
          </p>
        )}
        <div ref={bottom} />
      </div>
      {highlight && <div className="excerpt">“{highlight.slice(0, 125)}”</div>}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          if (!text.trim() || busy) return;
          act(async () => {
            const j = await post<Job>(base + mode, {
              model: taskModel(mode),
              message: text,
              note_id: note?.id,
              highlight,
            });
            setJob(j);
            await runJob(j, (s) => setDelta((v) => v + s));
            setReload((v) => v + 1);
            setText("");
          });
        }}
      >
        <textarea
          aria-label="Tutor question"
          placeholder="Ask your tutor…"
          rows={2}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <div>
          {job && (
            <button
              type="button"
              className="quiet"
              onClick={() => post("/jobs/" + job.job_id + "/cancel", {})}
            >
              Cancel
            </button>
          )}
          <button
            aria-label="Send question"
            disabled={busy || !text.trim()}
            className="primary icon"
          >
            <ArrowUp size={17} />
          </button>
        </div>
      </form>
    </aside>
  );
}
