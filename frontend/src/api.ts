import type { components } from "./schema";
export type Space = components["schemas"]["Space"];
export type Job = components["schemas"]["PendingJob"];
export type Note = components["schemas"]["Note"];
export type Citation = components["schemas"]["Chunk"];
export type Source = components["schemas"]["Source"];
export type Module = components["schemas"]["Module"];
export type Deadline = components["schemas"]["Deadline"];
export type Message = components["schemas"]["ChatMessage"];
export const base = "/api/v1";

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(base + path, init);
  const data = res.status === 204 ? null : await res.json();
  if (!res.ok) {
    const detail = data?.detail;
    throw new Error(
      typeof detail === "string"
        ? detail
        : Array.isArray(detail)
          ? detail.map((v) => v.msg).join(". ")
          : "Request failed (" + res.status + ")",
    );
  }
  return data as T;
}
export function post<T>(path: string, body: unknown): Promise<T> {
  return api<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}
export function runJob<T>(job: Job, onDelta?: (s: string) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const stream = new EventSource(base + "/jobs/" + job.job_id + "/events");
    let failures = 0;
    stream.addEventListener("open", () => {
      failures = 0;
    });
    stream.addEventListener("delta", (event: MessageEvent) =>
      onDelta?.(JSON.parse(event.data).text ?? ""),
    );
    stream.addEventListener("completed", (event: MessageEvent) => {
      stream.close();
      resolve(JSON.parse(event.data));
    });
    for (const kind of ["failed", "cancelled"]) {
      stream.addEventListener(kind, (event: MessageEvent) => {
        stream.close();
        reject(new Error(JSON.parse(event.data).error || kind));
      });
    }
    stream.onerror = async () => {
      try {
        const status = await api<{ state: string; error?: string; result: T }>(
          "/jobs/" + job.job_id,
        );
        if (status.state === "completed") {
          stream.close();
          resolve(status.result);
        } else if (["failed", "cancelled"].includes(status.state)) {
          stream.close();
          reject(new Error(status.error || status.state));
        }
      } catch {
        if (++failures >= 3) {
          stream.close();
          reject(
            new Error(
              "Lost contact with the local server. Reopen the workspace when it is available.",
            ),
          );
        }
      }
    };
  });
}
export const detailOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
