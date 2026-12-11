import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch, rememberJobAccess } from "./api.js";
import type { CitationReport, PageCoverage, PacketCoverage, QuickResult, UiDeep, UiFile } from "./types.js";
import { backoffMs, cadenceMs, pollOnce, type CardSeen, type PollFlags, type PolledCard } from "./poll.js";

export interface JobState {
  jobId: string | null;
  files: UiFile[];
  deep: UiDeep;
  connectionError: string | null;
  uploadNote: string | null;
  uploading: boolean;
  start: (files: File[]) => Promise<void>;
}

const EXPIRED = "This review expired. Start a new review from the home page.";
const GONE = "This review is unavailable. It may have expired or require sign-in.";
const INTERRUPTED = "Connection interrupted. Reconnecting…";

/** The UI's status vocabulary, from the worker's stage text. Only used while a document has no card. */
function stageStatus(stage: string | undefined): UiFile["status"] {
  if (!stage) return "queued";
  if (/transcrib|page image|vision/.test(stage)) return "vision";
  if (/analy|flagg/.test(stage)) return "analyzing";
  if (/extract|text layer/.test(stage)) return "extracting";
  return "queued";
}

/** A finished document's card, merged into its file. */
function cardToFile(file: UiFile, card: PolledCard): UiFile {
  if (card.status === "ready") {
    const body = card.payload as { result: QuickResult; coverage: PageCoverage };
    return { ...file, status: "ready", result: body.result, coverage: body.coverage, livePoints: [], error: null };
  }
  const body = card.payload as { message: string; coverage?: PageCoverage; includedInReview?: boolean };
  return {
    ...file,
    status: "error",
    error: body.message,
    coverage: body.coverage,
    includedInReview: body.includedInReview,
    livePoints: [],
  };
}

/** The packet's coverage, built from the names the manifest gave each card. */
function packetCoverageFrom(files: UiFile[]): PacketCoverage {
  const empty: PageCoverage = { pages_total: 0, pages_read: 0, unread_pages: [], sparse_pages: [] };
  const documents = files.map((file) => ({
    ...(file.coverage ?? empty),
    filename: file.name,
    error: file.status === "error" ? (file.error ?? null) : null,
  }));
  return {
    partial: documents.some((doc) => doc.error !== null || doc.unread_pages.length > 0 || doc.sparse_pages.length > 0),
    documents,
  };
}

export function useJob(): JobState {
  const [jobId, setJobId] = useState<string | null>(null);
  const [files, setFiles] = useState<UiFile[]>([]);
  const [deep, setDeep] = useState<UiDeep>({ status: "idle", sections: [] });
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [uploadNote, setUploadNote] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);

  // The loop's state lives in refs: it must survive renders without restarting, and a stale closure
  // must never decide whether a card is new.
  const timer = useRef<number | null>(null);
  const etag = useRef<string | null>(null);
  const seen = useRef<CardSeen>(new Map());
  const flags = useRef<PollFlags>({});
  const failures = useRef(0);
  const activeJob = useRef<string | null>(null);

  const stop = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    activeJob.current = null;
  }, []);

  /** One cycle of the loop. Every outcome either schedules the next cycle or ends the loop. */
  const tick = useCallback(
    async (id: string): Promise<void> => {
      timer.current = null;
      if (activeJob.current !== id) return;
      const result = await pollOnce(id, etag.current, seen.current, apiFetch, flags.current);
      if (activeJob.current !== id) return;

      const next = (delay: number) => {
        if (activeJob.current !== id || delay <= 0) return;
        timer.current = window.setTimeout(() => void tick(id), delay);
      };

      if (result.gone) {
        stop();
        setConnectionError(GONE);
        return;
      }
      if (result.failed) {
        failures.current += 1;
        setConnectionError(INTERRUPTED);
        next(backoffMs(failures.current));
        return;
      }

      failures.current = 0;
      setConnectionError(null);

      if (result.unchanged || !result.status) {
        // Nothing changed. Keep the stage's cadence, which the last real status set.
        next(3_000);
        return;
      }

      const status = result.status;
      etag.current = result.etag;

      setFiles((previous) => {
        const base = previous.length === status.files.length && previous.length
          ? previous
          : status.files.map((file) => ({ index: file.index, name: file.name, size: file.size, status: "queued" as const, livePoints: [] }));
        return base.map((file) => {
          const card = seen.current.get(file.index);
          if (card) return cardToFile(file, card);
          if (status.stage && status.status !== "ready" && status.status !== "failed") {
            return { ...file, status: stageStatus(status.stage), detail: status.stage };
          }
          return file;
        });
      });

      if (status.status === "expired") {
        stop();
        setConnectionError(EXPIRED);
        return;
      }

      if (status.status === "ready" || status.status === "failed") {
        // Terminal. The cards are final, so the packet's coverage can be stated once, here.
        // Derived from the cards the poll has already seen, not from the updater above, which must stay pure.
        stop();
        const cards: UiFile[] = status.files.map((file) => {
          const card = seen.current.get(file.index);
          const base: UiFile = { index: file.index, name: file.name, size: file.size, status: "queued", livePoints: [] };
          return card ? cardToFile(base, card) : base;
        });

        if (status.status === "ready") {
          const review = result.review;
          const citations = review?.citations as CitationReport | undefined;
          const coverage = (review?.coverage as PacketCoverage | undefined) ?? packetCoverageFrom(cards);
          setDeep({
            status: "ready",
            sections: [],
            ...(citations ? { citations } : {}),
            coverage,
            // The button appears only for a PDF the server says is there.
            export: status.report ? { status: "ready" } : { status: "error", error: "The report is not available yet." },
          });
        } else {
          setDeep({ status: "error", sections: [], error: status.error ?? "The review failed." });
        }
        return;
      }

      if (status.status === "reviewing" || status.status === "exporting") {
        setDeep((current) => (current.status === "idle" ? { status: "running", sections: [] } : current));
      }

      next(cadenceMs(status.status, status.stage));
    },
    [stop],
  );

  const follow = useCallback(
    (id: string) => {
      stop();
      etag.current = null;
      seen.current = new Map();
      flags.current = {};
      failures.current = 0;
      activeJob.current = id;
      void tick(id);
    },
    [stop, tick],
  );

  const start = useCallback(
    async (selected: File[]) => {
      if (!selected.length || uploading) return;
      setUploading(true);
      setUploadNote(null);
      let id: string | null = null;
      try {
        // 1. Create the job: the controller returns one presigned POST per file.
        const response = await apiFetch("/api/uploads", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ files: selected.map((file) => ({ name: file.name, size: file.size })) }),
        });
        if (response.status === 429) {
          throw new Error("There are already reviews in progress. Try again in a minute.");
        }
        const created = (await response.json().catch(() => ({}))) as {
          jobId?: string;
          jobAccess?: string;
          uploads?: { key: string; url: string; fields: Record<string, string> }[];
          error?: string;
        };
        if (!response.ok || !created.jobId || !created.uploads) {
          throw new Error(created.error ?? "Upload could not start.");
        }

        id = created.jobId;
        if (created.jobAccess) rememberJobAccess(id, created.jobAccess);
        setJobId(id);
        setFiles(
          selected.map((file, index) => ({ index, name: file.name, size: file.size, status: "uploading", livePoints: [] })),
        );
        const url = new URL(location.href);
        url.searchParams.set("job", id);
        history.replaceState(null, "", url);

        // 2. Upload each file straight to S3. The bytes never pass through the controller or Lambda.
        // The browser's own view of this response is not trustworthy — a cross-origin reply the page
        // is not allowed to read looks identical to a failed one — so the upload is judged by step 3.
        for (let index = 0; index < selected.length; index++) {
          const descriptor = created.uploads[index];
          if (!descriptor) continue;
          const form = new FormData();
          for (const [name, value] of Object.entries(descriptor.fields)) form.append(name, value);
          form.append("file", selected[index] as File);
          await fetch(descriptor.url, { method: "POST", body: form }).catch(() => null);
        }

        // 3. Seal: the controller checks each file is a PDF, then starts the worker. Its `missing`
        // list is the only trustworthy statement about what arrived, because the server looked.
        const sealed = await apiFetch(`/api/jobs/${id}/seal`, { method: "POST" });
        if (!sealed.ok) {
          const body = await sealed.json().catch(() => ({})) as { error?: string };
          if (sealed.status === 429) {
            setJobId(null);
            setFiles([]);
            const url = new URL(location.href);
            url.searchParams.delete("job");
            history.replaceState(null, "", url);
            id = null;
          }
          throw new Error(body.error ?? "Could not finish the upload.");
        }
        const outcome = (await sealed.json().catch(() => ({}))) as { missing?: number[] };
        if (outcome.missing?.length) {
          const missing = outcome.missing;
          setFiles((previous) =>
            previous.map((file) =>
              missing.includes(file.index)
                ? { ...file, status: "error", error: "This file did not reach the server." }
                : file,
            ),
          );
        }

        // 4. Follow the job. From here on the server is the only source of truth.
        follow(id);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Upload failed.";
        if (id) setConnectionError(message);
        else setUploadNote(message);
      } finally {
        setUploading(false);
      }
    },
    [follow, uploading],
  );

  // A reload resumes polling. Hosted demo access stays in this tab's session storage.
  useEffect(() => {
    const requested = new URLSearchParams(location.search).get("job");
    if (!requested) return;
    setJobId(requested);
    follow(requested);
    return stop;
  }, [follow, stop]);

  useEffect(() => stop, [stop]);

  return { jobId, files, deep, connectionError, uploadNote, uploading, start };
}
