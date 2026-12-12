import TaskModel, { taskModel } from "./TaskModel";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  CircleDashed,
  Clock,
  History,
  Sparkles,
  X,
} from "lucide-react";
import { api, post, runJob } from "./api";
import "./recall.css";

import type { components } from "./schema";

type Attempt = components["schemas"]["Attempt"];
type ConceptSummary = components["schemas"]["ConceptSummary"];
type Queue = components["schemas"]["RecallQueue"];
type Format = Attempt["format"];
type Rating = NonNullable<Attempt["effective_rating"]>;
type Confidence = Attempt["confidence"];
type ConceptFilter = "all" | "due" | "attention" | "mastered";
type Props = {
  spaceId: string;
  sourceIds: string[];
  moduleId?: string;
  moduleName?: string;
};
type Job = { job_id: string };

const formatLabels: Record<Format, string> = {
  qa: "Q&A",
  cloze: "Cloze",
  open: "Open question",
};

const formatBadges: Record<Format, string> = {
  qa: "Q&A Flashcard",
  cloze: "Cloze",
  open: "Open Question",
};

const ratings: { value: Rating; desc: string; tone: string }[] = [
  { value: "Again", desc: "Forgot", tone: "again" },
  { value: "Hard", desc: "Struggled", tone: "hard" },
  { value: "Good", desc: "Recalled", tone: "good" },
  { value: "Easy", desc: "Instant", tone: "easy" },
];

const confidences: { value: Confidence; label: string; desc: string }[] = [
  { value: "guess", label: "Guess", desc: "Unsure guess" },
  { value: "unsure", label: "Unsure", desc: "Partial recall" },
  { value: "sure", label: "Sure", desc: "Confident" },
];

function cap(s: string) {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

function timeLabel(value: string) {
  return new Date(value).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function shortDate(value: string) {
  return new Date(value).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}

function relativeTime(value: string, nowMs = Date.now()) {
  const diff = new Date(value).getTime() - nowMs;
  if (diff <= 0) return "Due now";
  const mins = Math.round(diff / 60_000);
  if (mins < 1) return "In <1m";
  if (mins < 60) return `In ${mins}m`;
  const hours = Math.round(diff / 3_600_000);
  if (hours < 24) return `In ${hours}h`;
  const days = Math.round(diff / 86_400_000);
  if (days < 30) return `In ${days}d`;
  return shortDate(value);
}

function ratingTone(rating: Rating | null | undefined) {
  if (!rating) return "neutral";
  return rating.toLowerCase();
}

function masteryTone(mastery: number | null, misconception: boolean) {
  if (misconception) return "low";
  if (mastery === null) return "new";
  if (mastery >= 0.8) return "good";
  if (mastery >= 0.5) return "warn";
  return "low";
}

function PromptText({
  prompt,
  format,
  revealedAnswer,
}: {
  prompt: string;
  format: Format;
  revealedAnswer?: string | null;
}) {
  if (format !== "cloze") return <>{prompt}</>;
  const parts = prompt.split(/(\[…\]|\[\.\.\.\])/g);
  if (parts.length === 1) return <>{prompt}</>;
  return (
    <>
      {parts.map((part, i) =>
        part === "[…]" || part === "[...]" ? (
          revealedAnswer ? (
            <span key={i} className="recall-cloze-blank filled">
              {revealedAnswer}
            </span>
          ) : (
            <span
              key={i}
              className="recall-cloze-blank"
              aria-label="missing phrase"
            >
              blank
            </span>
          )
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  );
}

function Feedback({ attempt }: { attempt: Attempt }) {
  const grade = attempt.assessment;
  const effectiveScore = grade
    ? Math.round(attempt.corrected_score ?? grade.score)
    : null;
  const scoreTone =
    effectiveScore === null
      ? "neutral"
      : effectiveScore >= 80
        ? "good"
        : effectiveScore >= 50
          ? "warn"
          : "low";

  return (
    <div className="recall-feedback">
      {grade ? (
        <>
          <div className={`recall-score-card tone-${scoreTone}`}>
            <div className="recall-score-top">
              <h4>Rubric score · {effectiveScore}%</h4>
              {attempt.corrected_score !== null && (
                <small>Original assessment {Math.round(grade.score)}%</small>
              )}
            </div>
            <div className="recall-score-bar" aria-hidden="true">
              <div
                className={`recall-score-fill tone-${scoreTone}`}
                style={{ width: `${Math.max(4, effectiveScore ?? 0)}%` }}
              />
            </div>
          </div>

          {attempt.answer && (
            <div className="recall-answer-block">
              <h4>Your answer</h4>
              <p className="written-answer">{attempt.answer}</p>
            </div>
          )}

          {(grade.what_was_right.length > 0 ||
            grade.what_was_missing.length > 0 ||
            grade.detected_misconceptions.length > 0) && (
            <div className="recall-rubric-grid">
              {grade.what_was_right.length > 0 && (
                <div className="recall-rubric-box covered">
                  <strong>
                    <CheckCircle2 size={14} aria-hidden="true" /> Covered
                  </strong>
                  <ul>
                    {grade.what_was_right.map((p, i) => (
                      <li key={i}>{p.text}</li>
                    ))}
                  </ul>
                </div>
              )}
              {grade.what_was_missing.length > 0 && (
                <div className="recall-rubric-box missing">
                  <strong>
                    <CircleDashed size={14} aria-hidden="true" /> Missing
                  </strong>
                  <ul>
                    {grade.what_was_missing.map((p, i) => (
                      <li key={i}>{p.text}</li>
                    ))}
                  </ul>
                </div>
              )}
              {grade.detected_misconceptions.length > 0 && (
                <div className="recall-rubric-box misconception">
                  <strong>
                    <AlertTriangle size={14} aria-hidden="true" />{" "}
                    Misconceptions
                  </strong>
                  <ul>
                    {grade.detected_misconceptions.map((m, i) => (
                      <li key={i}>{m}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </>
      ) : (
        <div
          className={
            attempt.answer ? "recall-compare two-col" : "recall-compare"
          }
        >
          {attempt.answer && (
            <div className="recall-compare-box mine">
              <h4>Your answer</h4>
              <p className="written-answer">{attempt.answer}</p>
            </div>
          )}
          {attempt.expected && (
            <div className="recall-compare-box reference">
              <h4>Reference answer</h4>
              <p>{attempt.expected}</p>
            </div>
          )}
        </div>
      )}

      {attempt.evidence.length > 0 && (
        <details className="recall-evidence">
          <summary>
            <BookOpen size={14} aria-hidden="true" />
            <span>Source evidence</span>
            <span className="recall-evidence-count">
              {attempt.evidence.length}{" "}
              {attempt.evidence.length === 1 ? "passage" : "passages"}
            </span>
            <ChevronDown
              size={14}
              className="recall-chevron"
              aria-hidden="true"
            />
          </summary>
          <div className="recall-evidence-list">
            {attempt.evidence.map((c) => (
              <blockquote key={c.id}>
                <a
                  target="_blank"
                  rel="noreferrer"
                  href={`/api/v1/source-versions/${encodeURIComponent(c.version_id)}/file${c.locator.match(/^p\. (\d+)$/) ? `#page=${c.locator.slice(3)}` : ""}`}
                >
                  <span>
                    {c.filename} · {c.locator}
                  </span>
                  <ArrowUpRight size={13} aria-hidden="true" />
                </a>
                <p>{c.text}</p>
              </blockquote>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

function Correction({
  attempt,
  save,
  disabled,
}: {
  attempt: Attempt;
  save: (id: string, body: unknown) => void;
  disabled: boolean;
}) {
  const [percent, setPercent] = useState(
    String(
      attempt.corrected_score ?? Math.round(attempt.assessment?.score ?? 0),
    ),
  );
  const [rating, setRating] = useState<Rating>(
    attempt.effective_rating ?? "Good",
  );
  return (
    <details className="recall-correction">
      <summary>Correct grade</summary>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save(
            attempt.id,
            attempt.format === "open"
              ? { score: Number(percent) }
              : { rating },
          );
        }}
      >
        {attempt.format === "open" ? (
          <label>
            <span>Corrected score (%)</span>
            <input
              aria-label="Corrected score"
              type="number"
              min="0"
              max="100"
              step="any"
              required
              value={percent}
              onChange={(e) => setPercent(e.target.value)}
            />
          </label>
        ) : (
          <label>
            <span>Corrected rating</span>
            <select
              value={rating}
              onChange={(e) => setRating(e.target.value as Rating)}
            >
              {ratings.map((v) => (
                <option key={v.value} value={v.value}>
                  {v.value}
                </option>
              ))}
            </select>
          </label>
        )}
        <button disabled={disabled}>Save correction</button>
      </form>
    </details>
  );
}

export default function Recall(props: Props) {
  return (
    <RecallSpace
      key={`${props.spaceId}:${props.moduleId ?? ""}`}
      {...props}
    />
  );
}

function RecallSpace({ spaceId, sourceIds, moduleId, moduleName }: Props) {
  const prefix = `/spaces/${encodeURIComponent(spaceId)}/recall`;
  const [queue, setQueue] = useState<Queue | null>(null);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [confidence, setConfidence] = useState<Confidence | null>(null);
  const [answer, setAnswer] = useState("");
  const [formats, setFormats] = useState<Format[]>(["qa", "cloze", "open"]);
  const [busy, setBusy] = useState(false);
  const [jobId, setJobId] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [showGenerator, setShowGenerator] = useState<boolean | null>(null);
  const [conceptFilter, setConceptFilter] = useState<ConceptFilter>("all");
  const [sessionCompleted, setSessionCompleted] = useState(0);
  const [history, setHistory] = useState<{
    id: string;
    title: string;
    attempts: Attempt[];
  } | null>(null);
  const requestId = useRef("");
  const mounted = useRef(true);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const current = queue?.due[0];
  const active = attempt ?? current?.attempt ?? null;

  const refresh = useCallback(async () => {
    const query = moduleId
      ? `?module_id=${encodeURIComponent(moduleId)}`
      : "";
    const data = await api<Queue>(`${prefix}/queue${query}`);
    if (mounted.current) setQueue(data);
  }, [prefix, moduleId]);

  useEffect(() => {
    mounted.current = true;
    refresh().catch((e) => {
      if (mounted.current) setError(String(e));
    });
    return () => {
      mounted.current = false;
    };
  }, [refresh]);

  useEffect(() => {
    if (!queue || queue.due.length || !queue.concepts.length || busy || attempt)
      return;
    const nextDue = Math.min(
      ...queue.concepts.map((c) => new Date(c.due_at).getTime()),
    );
    const timer = setTimeout(
      () => refresh().catch((e) => setError(String(e))),
      Math.min(86400000, Math.max(300, nextDue - Date.now() + 100)),
    );
    return () => clearTimeout(timer);
  }, [queue, busy, attempt, refresh]);

  // Auto-grow the answer textarea without manual resize handles.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(320, Math.max(96, el.scrollHeight))}px`;
  }, [answer, active]);

  async function act(work: () => Promise<void>) {
    if (busy) return;
    setError("");
    setNotice("");
    setBusy(true);
    try {
      await work();
    } catch (e) {
      if (mounted.current)
        setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mounted.current) {
        setBusy(false);
        setJobId("");
      }
    }
  }

  async function job<T>(path: string, body: unknown) {
    const handle = await post<Job>(prefix + path, body);
    setJobId(handle.job_id);
    return runJob<T>(handle);
  }

  async function generate() {
    const result = await job<{ concept_ids: string[]; item_ids: string[] }>(
      "/generate",
      {
        formats,
        source_ids: sourceIds,
        module_id: moduleId || null,
        model: taskModel("practice"),
      },
    );
    setNotice(
      `${result.item_ids.length} practice item${result.item_ids.length === 1 ? "" : "s"} ready.`,
    );
    setShowGenerator(false);
    await refresh();
  }

  async function grade(record: Attempt) {
    const assessed = await job<Attempt>(`/attempts/${record.id}/grade`, {
      model: taskModel("grading"),
    });
    setAttempt(assessed);
    await refresh();
  }

  async function reveal() {
    if (!confidence || !current) return;
    if (!requestId.current) requestId.current = crypto.randomUUID();
    const record = await post<Attempt>(prefix + "/attempts", {
      attempt_id: requestId.current,
      item_id: current.item.id,
      turn_number: current.turn_number,
      confidence,
      answer,
    });
    setAttempt(record);
    if (record.format === "open" && !record.reviewed_at) await grade(record);
  }

  async function rate(rating: Rating) {
    if (!active) return;
    setAttempt(
      await post<Attempt>(`${prefix}/attempts/${active.id}/rating`, {
        rating,
      }),
    );
    await refresh();
  }

  function next() {
    setSessionCompleted((n) => (queue && queue.due.length > 0 ? n + 1 : 0));
    setAttempt(null);
    setConfidence(null);
    setAnswer("");
    requestId.current = "";
    refresh().catch((e) => setError(String(e)));
  }

  async function showHistory(id: string) {
    setHistory(await api(prefix + "/concepts/" + id));
  }

  async function correct(id: string, body: unknown) {
    const updated = await post<Attempt>(
      `${prefix}/attempts/${id}/override`,
      body,
    );
    if (attempt?.id === id) setAttempt(updated);
    if (history) await showHistory(history.id);
    await refresh();
    setNotice("Grade corrected. The concept schedule has been updated.");
  }

  // Keyboard shortcuts: Escape closes history drawer; 1-3 pick confidence; 1-4 pick FSRS rating.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && history) {
        setHistory(null);
        return;
      }
      if (busy || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (!active && current) {
        if (e.key === "1") setConfidence("guess");
        else if (e.key === "2") setConfidence("unsure");
        else if (e.key === "3") setConfidence("sure");
      } else if (active && !active.reviewed_at && active.format !== "open") {
        const idx = Number(e.key) - 1;
        if (idx >= 0 && idx < ratings.length) {
          void act(() => rate(ratings[idx].value));
        }
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const scope = sourceIds.length
    ? `${sourceIds.length} selected source${sourceIds.length === 1 ? "" : "s"}`
    : moduleId
      ? moduleName
        ? `module “${moduleName}”`
        : "this module"
      : "all sources in this space";

  const scopePill = sourceIds.length
    ? `${sourceIds.length} selected source${sourceIds.length === 1 ? "" : "s"}`
    : moduleId
      ? moduleName || "This module"
      : "All sources";

  const stats = useMemo(() => {
    const concepts = queue?.concepts ?? [];
    const dueIds = new Set((queue?.due ?? []).map((d) => d.concept_id));
    const dueCount = queue?.due.length ?? 0;
    const misconceptionCount = concepts.filter((c) => c.misconception).length;
    const attentionCount = concepts.filter(
      (c) => c.misconception || (c.mastery !== null && c.mastery < 0.7),
    ).length;
    const masteredCount = concepts.filter(
      (c) => !c.misconception && c.mastery !== null && c.mastery >= 0.8,
    ).length;
    const reviewed = concepts.filter((c) => c.mastery !== null);
    const avgRetention = reviewed.length
      ? Math.round(
          (reviewed.reduce((acc, c) => acc + (c.mastery ?? 0), 0) /
            reviewed.length) *
            100,
        )
      : null;
    const nextDue =
      dueCount === 0 && concepts.length > 0
        ? concepts.reduce((best, c) =>
            new Date(c.due_at).getTime() < new Date(best.due_at).getTime()
              ? c
              : best,
          ).due_at
        : null;
    const deadlines = concepts
      .map((c) => c.deadline)
      .filter((d): d is string => Boolean(d))
      .sort((a, b) => new Date(a).getTime() - new Date(b).getTime());
    return {
      dueIds,
      dueCount,
      totalConcepts: concepts.length,
      misconceptionCount,
      attentionCount,
      masteredCount,
      reviewedCount: reviewed.length,
      avgRetention,
      nextDue,
      earliestDeadline: deadlines[0] ?? null,
    };
  }, [queue]);

  const filteredConcepts = useMemo(() => {
    const concepts = queue?.concepts ?? [];
    const filterFn: Record<ConceptFilter, (c: ConceptSummary) => boolean> = {
      all: () => true,
      due: (c) => stats.dueIds.has(c.id),
      attention: (c) =>
        c.misconception || (c.mastery !== null && c.mastery < 0.7),
      mastered: (c) =>
        !c.misconception && c.mastery !== null && c.mastery >= 0.8,
    };
    return concepts.filter(filterFn[conceptFilter]);
  }, [queue, conceptFilter, stats.dueIds]);

  const generatorOpen =
    showGenerator !== null
      ? showGenerator
      : Boolean(queue && queue.concepts.length === 0);

  const cardFormat = active?.format ?? current?.item.format;
  const activeConcept = queue?.concepts.find(
    (c) => c.id === (active?.concept_id ?? current?.concept_id),
  );
  const isRated = Boolean(active?.reviewed_at);
  const remainingDue = queue?.due.length ?? 0;
  const cardIndex = sessionCompleted + 1;
  const cardTotal = Math.max(
    cardIndex,
    sessionCompleted + (isRated ? 1 + remainingDue : remainingDue),
  );
  const progressPct =
    cardTotal > 0
      ? Math.max(
          isRated ? 100 : 8,
          Math.min(
            100,
            Math.round(
              ((isRated ? cardIndex : cardIndex - 1) / cardTotal) * 100,
            ),
          ),
        )
      : 0;

  const canReveal =
    !busy &&
    Boolean(confidence) &&
    (current?.item.format !== "open" || Boolean(answer.trim()));

  const historyConcept = history
    ? queue?.concepts.find((c) => c.id === history.id)
    : undefined;

  return (
    <section className="recall-panel" aria-label="Active recall">
      {queue && (
        <div className="recall-stats" aria-label="Recall overview">
          <div
            className={
              stats.dueCount > 0
                ? "recall-stat accent-highlight"
                : "recall-stat"
            }
          >
            <span className="recall-stat-label">Due now</span>
            <strong className="recall-stat-value">{stats.dueCount}</strong>
            <span className="recall-stat-sub">
              {stats.dueCount > 0
                ? "Ready to review"
                : stats.totalConcepts > 0
                  ? "All caught up"
                  : "No cards yet"}
            </span>
          </div>
          <div
            className={
              stats.misconceptionCount > 0
                ? "recall-stat error-highlight"
                : stats.attentionCount > 0
                  ? "recall-stat warn-highlight"
                  : "recall-stat"
            }
          >
            <span className="recall-stat-label">Needs attention</span>
            <strong className="recall-stat-value">
              {stats.attentionCount}
            </strong>
            <span className="recall-stat-sub">
              {stats.misconceptionCount > 0
                ? `${stats.misconceptionCount} high-confidence error${stats.misconceptionCount === 1 ? "" : "s"}`
                : stats.attentionCount > 0
                  ? "Below 70% recall"
                  : "None flagged"}
            </span>
          </div>
          <div className="recall-stat">
            <span className="recall-stat-label">Avg. retention</span>
            <strong className="recall-stat-value">
              {stats.avgRetention !== null ? `${stats.avgRetention}%` : "—"}
            </strong>
            <span className="recall-stat-sub">
              {stats.reviewedCount} of {stats.totalConcepts} reviewed
            </span>
          </div>
          <div className="recall-stat">
            <span className="recall-stat-label">Next review</span>
            <strong className="recall-stat-value">
              {stats.dueCount > 0
                ? "Now"
                : stats.nextDue
                  ? relativeTime(stats.nextDue)
                  : "—"}
            </strong>
            <span className="recall-stat-sub">
              {stats.dueCount > 0
                ? stats.earliestDeadline
                  ? `Deadline ${shortDate(stats.earliestDeadline)}`
                  : `${stats.dueCount} in queue`
                : stats.nextDue
                  ? timeLabel(stats.nextDue)
                  : "Generate to begin"}
            </span>
          </div>
        </div>
      )}

      <div className="recall-toolbar">
        <div className="recall-scope-badge">
          <span className="eyebrow">Scope</span>
          <strong>{scopePill}</strong>
        </div>
        <button
          type="button"
          className={
            generatorOpen ? "recall-gen-toggle open" : "recall-gen-toggle"
          }
          aria-expanded={generatorOpen}
          onClick={() => setShowGenerator(!generatorOpen)}
        >
          <Sparkles size={15} aria-hidden="true" />
          Generate practice
          <ChevronDown
            size={14}
            className="recall-chevron"
            aria-hidden="true"
          />
        </button>
      </div>

      {generatorOpen && (
        <div className="recall-generator">
          <div className="recall-generator-head">
            <div>
              <h3>Generate practice questions</h3>
              <p>Create source-backed recall prompts from {scope}.</p>
            </div>
          </div>
          <fieldset disabled={busy}>
            <legend>Question formats</legend>
            <div className="recall-format-grid">
              {(Object.keys(formatLabels) as Format[]).map((f) => {
                const checked = formats.includes(f);
                return (
                  <label
                    key={f}
                    className={
                      checked
                        ? "recall-format-chip checked"
                        : "recall-format-chip"
                    }
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) =>
                        setFormats(
                          e.target.checked
                            ? [...formats, f]
                            : formats.filter((x) => x !== f),
                        )
                      }
                    />
                    <span>{formatLabels[f]}</span>
                  </label>
                );
              })}
            </div>
            <p className="recall-format-note">
              Q&amp;A flashcards · Fill-in-the-blank cloze · Rubric-graded open
              questions
            </p>
          </fieldset>
          <div className="recall-generator-footer">
            <TaskModel task="practice" disabled={busy} />
            <button
              className="recall-primary"
              disabled={busy || !formats.length}
              onClick={() => act(generate)}
            >
              Generate questions <ArrowRight size={15} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {error && (
        <div role="alert" className="recall-error">
          <span>{error}</span>
          <button
            type="button"
            onClick={() =>
              act(async () => {
                await refresh();
              })
            }
          >
            Refresh
          </button>
        </div>
      )}
      {notice && (
        <div role="status" className="recall-notice">
          <Check size={15} aria-hidden="true" />
          <span>{notice}</span>
        </div>
      )}
      {busy && (
        <div role="status" className="recall-busy">
          <span className="recall-busy-label">Working…</span>
          {jobId && (
            <button
              type="button"
              onClick={() =>
                post("/jobs/" + jobId + "/cancel", {}).catch((e) =>
                  setError(String(e)),
                )
              }
            >
              Cancel
            </button>
          )}
        </div>
      )}
      {!queue && !error && (
        <p role="status" className="recall-loading">
          Loading reviews…
        </p>
      )}

      {(current || active) && cardFormat && (
        <article className="recall-card">
          <div className="recall-progress-track" aria-hidden="true">
            <div
              className="recall-progress-fill"
              style={{ width: `${progressPct}%` }}
            />
          </div>
          <div className="recall-card-inner">
            <header className="recall-card-meta">
              <div className="recall-card-tags">
                <span className={`recall-format-pill fmt-${cardFormat}`}>
                  {formatBadges[cardFormat]}
                </span>
                {activeConcept &&
                  activeConcept.title !==
                    (active?.prompt ?? current?.item.prompt) && (
                    <span className="recall-concept-pill">
                      {activeConcept.title}
                    </span>
                  )}
                {activeConcept?.misconception && (
                  <span className="recall-flag-pill warn">
                    <AlertTriangle size={12} aria-hidden="true" />
                    High-confidence error
                  </span>
                )}
                {activeConcept?.deadline && (
                  <span className="recall-flag-pill">
                    <Calendar size={12} aria-hidden="true" />
                    Due before {shortDate(activeConcept.deadline)}
                  </span>
                )}
              </div>
              <span className="recall-progress-label">
                {cardIndex} of {cardTotal} due
              </span>
            </header>

            <h3 className="recall-prompt">
              <PromptText
                prompt={active?.prompt ?? current!.item.prompt}
                format={cardFormat}
                revealedAnswer={active?.expected}
              />
            </h3>

            {!active ? (
              <div className="recall-step">
                <div className="recall-answer-field">
                  <div className="recall-field-head">
                    <label htmlFor="recall-answer">Your answer</label>
                    <span className="recall-shortcut-hint" aria-hidden="true">
                      ⌘/Ctrl + Enter
                    </span>
                  </div>
                  <textarea
                    id="recall-answer"
                    ref={textareaRef}
                    value={answer}
                    onChange={(e) => setAnswer(e.target.value)}
                    onKeyDown={(e) => {
                      if (
                        (e.metaKey || e.ctrlKey) &&
                        e.key === "Enter" &&
                        canReveal
                      ) {
                        e.preventDefault();
                        void act(reveal);
                      }
                    }}
                    disabled={busy}
                    rows={3}
                    maxLength={25000}
                    placeholder={
                      current?.item.format === "cloze"
                        ? "Type the missing words…"
                        : current?.item.format === "open"
                          ? "Explain the concept in your own words…"
                          : "Write your recall attempt before revealing…"
                    }
                  />
                </div>

                <fieldset disabled={busy} className="recall-confidence">
                  <legend>How confident are you?</legend>
                  <div className="recall-confidence-grid">
                    {confidences.map((c, idx) => (
                      <button
                        type="button"
                        key={c.value}
                        aria-label={c.label}
                        aria-pressed={confidence === c.value}
                        className={
                          confidence === c.value
                            ? "recall-seg active"
                            : "recall-seg"
                        }
                        onClick={() => setConfidence(c.value)}
                      >
                        <span className="recall-seg-head" aria-hidden="true">
                          <strong>{c.label}</strong>
                          <kbd>{idx + 1}</kbd>
                        </span>
                        <span className="recall-seg-sub" aria-hidden="true">
                          {c.desc}
                        </span>
                      </button>
                    ))}
                  </div>
                </fieldset>

                <div className="recall-card-actions">
                  <div className="recall-action-meta">
                    {cardFormat === "open" ? (
                      <TaskModel task="grading" disabled={busy} />
                    ) : !confidence ? (
                      <span className="recall-nudge">
                        Select confidence to continue
                      </span>
                    ) : null}
                  </div>
                  <button
                    className="recall-primary"
                    disabled={!canReveal}
                    onClick={() => act(reveal)}
                  >
                    {current?.item.format === "open"
                      ? "Grade answer"
                      : "Reveal answer"}{" "}
                    <ArrowRight size={15} aria-hidden="true" />
                  </button>
                </div>
              </div>
            ) : (
              <div className="recall-step">
                <Feedback attempt={active} />

                {active.reviewed_at ? (
                  <>
                    <div
                      className={`recall-result tone-${ratingTone(active.effective_rating)}`}
                    >
                      <Check size={16} aria-hidden="true" />
                      <span>
                        <strong>Rated {active.effective_rating}</strong>
                        {activeConcept &&
                          ` · Next review ${relativeTime(activeConcept.due_at).toLowerCase()} (${timeLabel(activeConcept.due_at)})`}
                      </span>
                    </div>
                    <div className="recall-post-actions">
                      <Correction
                        key={`${active.id}:${active.effective_rating}:${active.corrected_score}`}
                        attempt={active}
                        disabled={busy}
                        save={(id, body) => act(() => correct(id, body))}
                      />
                      <button
                        className="recall-primary"
                        disabled={busy}
                        onClick={next}
                      >
                        Continue <ArrowRight size={15} aria-hidden="true" />
                      </button>
                    </div>
                  </>
                ) : active.format === "open" ? (
                  <div className="recall-card-actions">
                    <TaskModel task="grading" disabled={busy} />
                    <button
                      className="recall-primary"
                      disabled={busy}
                      onClick={() => act(() => grade(active))}
                    >
                      Grade answer <ArrowRight size={15} aria-hidden="true" />
                    </button>
                  </div>
                ) : (
                  <fieldset disabled={busy} className="recall-rating-field">
                    <legend>How well did you recall it?</legend>
                    <div className="recall-rating-grid">
                      {ratings.map((r, idx) => (
                        <button
                          type="button"
                          key={r.value}
                          aria-label={r.value}
                          className={`recall-rate-btn tone-${r.tone}`}
                          onClick={() => act(() => rate(r.value))}
                        >
                          <span className="recall-seg-head" aria-hidden="true">
                            <strong>{r.value}</strong>
                            <kbd>{idx + 1}</kbd>
                          </span>
                          <span className="recall-seg-sub" aria-hidden="true">
                            {r.desc}
                          </span>
                        </button>
                      ))}
                    </div>
                  </fieldset>
                )}
              </div>
            )}
          </div>
        </article>
      )}

      {queue && !current && !active && (
        <div className="recall-empty">
          <div className="recall-empty-icon">
            {queue.concepts.length ? (
              <CheckCircle2 size={24} strokeWidth={1.6} aria-hidden="true" />
            ) : (
              <BookOpen size={24} strokeWidth={1.6} aria-hidden="true" />
            )}
          </div>
          <h3>
            {queue.concepts.length
              ? "All caught up for now"
              : moduleId
                ? "No practice items in this module yet"
                : "Start your first recall session"}
          </h3>
          <p>
            {queue.concepts.length
              ? stats.nextDue
                ? `Your next scheduled concept is due ${relativeTime(stats.nextDue).toLowerCase()} (${timeLabel(stats.nextDue)}). Inspect any concept below to review past attempts.`
                : "Your next review appears automatically when a concept is due."
              : "Generate Q&A, Cloze, and rubric-graded open questions directly from your imported sources."}
          </p>
          {queue.concepts.length > 0 && !generatorOpen && (
            <button
              type="button"
              onClick={() => setShowGenerator(true)}
            >
              <Sparkles size={14} aria-hidden="true" />
              Generate more practice
            </button>
          )}
        </div>
      )}

      {!!queue?.concepts.length && (
        <section className="recall-concepts" aria-label="Concept mastery">
          <div className="recall-concepts-head">
            <h2>
              Concept mastery <em>{filteredConcepts.length}</em>
            </h2>
            <div className="recall-filter-tabs" role="tablist">
              {(
                [
                  { id: "all", label: "All", count: stats.totalConcepts },
                  { id: "due", label: "Due", count: stats.dueCount },
                  {
                    id: "attention",
                    label: "Needs attention",
                    count: stats.attentionCount,
                  },
                  {
                    id: "mastered",
                    label: "Mastered",
                    count: stats.masteredCount,
                  },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={conceptFilter === tab.id}
                  className={
                    conceptFilter === tab.id
                      ? "recall-tab active"
                      : "recall-tab"
                  }
                  onClick={() => setConceptFilter(tab.id)}
                >
                  {tab.label}
                  <span>{tab.count}</span>
                </button>
              ))}
            </div>
          </div>

          {filteredConcepts.length === 0 ? (
            <p className="recall-filter-empty">
              No concepts match this filter right now.
            </p>
          ) : (
            <ul className="recall-concept-list">
              {filteredConcepts.map((c) => {
                const due = stats.dueIds.has(c.id);
                const pct =
                  c.mastery === null ? null : Math.round(c.mastery * 100);
                const tone = masteryTone(c.mastery, c.misconception);
                return (
                  <li key={c.id}>
                    <button
                      type="button"
                      className={
                        history?.id === c.id
                          ? "recall-concept-row selected"
                          : "recall-concept-row"
                      }
                      onClick={() => act(() => showHistory(c.id))}
                      disabled={busy}
                    >
                      <span className="recall-concept-main">
                        <strong>{c.title}</strong>
                        <span className="recall-concept-meta">
                          <span
                            className={
                              due
                                ? "recall-status-pill due"
                                : "recall-status-pill"
                            }
                          >
                            <Clock size={11} aria-hidden="true" />
                            {due ? "Due now" : relativeTime(c.due_at)}
                          </span>
                          {c.misconception && (
                            <span className="recall-status-pill error">
                              <AlertTriangle size={11} aria-hidden="true" />
                              Misconception
                            </span>
                          )}
                          {c.deadline && (
                            <span className="recall-status-pill">
                              <Calendar size={11} aria-hidden="true" />
                              Deadline {shortDate(c.deadline)}
                            </span>
                          )}
                          <span className="recall-concept-reviews">
                            {c.review_count}{" "}
                            {c.review_count === 1 ? "review" : "reviews"}
                          </span>
                        </span>
                      </span>
                      <span className="recall-concept-mastery">
                        <span className="recall-meter" aria-hidden="true">
                          <span
                            className={`recall-meter-fill tone-${tone}`}
                            style={{ width: `${pct ?? 0}%` }}
                          />
                        </span>
                        <span className={`recall-mastery-text tone-${tone}`}>
                          {pct === null ? "New" : `${pct}% recall`}
                        </span>
                        <History
                          size={15}
                          className="recall-concept-icon"
                          aria-hidden="true"
                        />
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}

      {history && (
        <aside
          className="recall-history"
          aria-label={`Review history for ${history.title}`}
        >
          <header className="recall-history-head">
            <div className="recall-history-title">
              <span className="eyebrow">Review history</span>
              <h3>{history.title}</h3>
            </div>
            <button
              type="button"
              className="icon"
              aria-label="Close review history"
              onClick={() => setHistory(null)}
            >
              <X size={17} />
            </button>
          </header>

          {historyConcept && (
            <div className="recall-history-summary">
              <div>
                <span className="eyebrow">Recall</span>
                <strong>
                  {historyConcept.mastery === null
                    ? "New"
                    : `${Math.round(historyConcept.mastery * 100)}%`}
                </strong>
              </div>
              <div>
                <span className="eyebrow">Schedule</span>
                <strong>
                  {stats.dueIds.has(historyConcept.id)
                    ? "Due now"
                    : relativeTime(historyConcept.due_at)}
                </strong>
              </div>
              <div>
                <span className="eyebrow">Attempts</span>
                <strong>{historyConcept.review_count}</strong>
              </div>
            </div>
          )}

          <div className="recall-history-list">
            {history.attempts.length === 0 ? (
              <p className="recall-history-empty">
                This concept has no completed reviews yet.
              </p>
            ) : (
              history.attempts.map((a) => {
                const highConfMiss =
                  a.confidence === "sure" && a.effective_rating === "Again";
                return (
                  <details key={a.id} className="recall-history-item">
                    <summary>
                      <span className="recall-history-sum-left">
                        <span className={`recall-format-pill fmt-${a.format}`}>
                          {formatLabels[a.format]}
                        </span>
                        <span
                          className={`recall-rating-pill tone-${ratingTone(a.effective_rating)}`}
                        >
                          {a.effective_rating}
                        </span>
                        {highConfMiss && (
                          <span className="recall-status-pill error">
                            Overconfident
                          </span>
                        )}
                      </span>
                      <span className="recall-history-sum-right">
                        <time>{timeLabel(a.reviewed_at!)}</time>
                        <ChevronDown
                          size={14}
                          className="recall-chevron"
                          aria-hidden="true"
                        />
                      </span>
                    </summary>
                    <div className="recall-history-body">
                      <p className="recall-history-prompt">
                        <PromptText
                          prompt={a.prompt}
                          format={a.format}
                          revealedAnswer={a.expected}
                        />
                      </p>
                      <div className="recall-history-meta">
                        <span>Confidence · {cap(a.confidence)}</span>
                        {a.original_rating !== a.effective_rating && (
                          <span>Original rating · {a.original_rating}</span>
                        )}
                      </div>
                      <Feedback attempt={a} />
                      <Correction
                        key={`${a.id}:${a.effective_rating}:${a.corrected_score}`}
                        attempt={a}
                        disabled={busy}
                        save={(id, body) => act(() => correct(id, body))}
                      />
                    </div>
                  </details>
                );
              })
            )}
          </div>
        </aside>
      )}
    </section>
  );
}
