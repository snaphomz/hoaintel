import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CitationReport,
  ExportState,
  PacketCoverage,
  PageCoverage,
  Point,
  QuickResult,
  UiDeep,
  UiFile,
} from "./types.js";

const jobUrl = (jobId: string, path: string): string => `/api/jobs/${jobId}${path}`;

export interface JobState {
  jobId: string | null;
  files: UiFile[];
  deep: UiDeep;
  connectionError: string | null;
  uploadNote: string | null;
  uploading: boolean;
  start: (files: File[]) => Promise<void>;
}

export function useJob(): JobState {
  const [jobId, setJobId] = useState<string | null>(null);
  const [files, setFiles] = useState<UiFile[]>([]);
  const [deep, setDeep] = useState<UiDeep>({ status: "idle", sections: [] });
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [uploadNote, setUploadNote] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const sourceRef = useRef<EventSource | null>(null);

  const patchFile = useCallback((index: number, patch: Partial<UiFile>) => {
    setFiles((previous) =>
      previous.map((file) => (file.index === index ? { ...file, ...patch } : file)),
    );
  }, []);

  const connect = useCallback(
    (id: string) => {
      sourceRef.current?.close();
      const source = new EventSource(jobUrl(id, "/events"));
      sourceRef.current = source;

      source.addEventListener("job", (event) => {
        const payload = JSON.parse((event as MessageEvent<string>).data) as {
          files: Omit<UiFile, "livePoints">[];
        };
        setFiles(payload.files.map((file) => ({ ...file, livePoints: [] })));
        setConnectionError(null);
      });

      source.addEventListener("doc", (event) => {
        const { index, status, detail } = JSON.parse((event as MessageEvent<string>).data) as {
          index: number;
          status: UiFile["status"];
          detail?: string;
        };
        patchFile(index, { status, detail });
      });

      source.addEventListener("doc:point", (event) => {
        const { index, pointIndex, point } = JSON.parse((event as MessageEvent<string>).data) as {
          index: number;
          pointIndex: number;
          point: Point;
        };
        setFiles((previous) =>
          previous.map((file) => {
            if (file.index !== index || file.status === "error") return file;
            const livePoints = file.livePoints.slice();
            livePoints[pointIndex] = point;
            return { ...file, livePoints };
          }),
        );
      });

      source.addEventListener("doc:ready", (event) => {
        const { index, result, coverage } = JSON.parse((event as MessageEvent<string>).data) as {
          index: number;
          result: QuickResult;
          coverage: PageCoverage;
        };
        patchFile(index, { status: "ready", result, coverage, livePoints: [] });
      });

      source.addEventListener("doc:error", (event) => {
        const { index, message, coverage, includedInReview } = JSON.parse(
          (event as MessageEvent<string>).data,
        ) as { index: number; message: string; coverage?: PageCoverage; includedInReview?: boolean };
        patchFile(index, {
          status: "error",
          error: message,
          coverage,
          includedInReview,
          livePoints: [],
        });
      });

      source.addEventListener("deep", () => {
        setDeep({ status: "running", sections: [] });
      });

      source.addEventListener("deep:section", (event) => {
        const { section } = JSON.parse((event as MessageEvent<string>).data) as { section: string };
        setDeep((previous) =>
          previous.sections.includes(section)
            ? previous
            : { ...previous, sections: [...previous.sections, section] },
        );
      });

      source.addEventListener("deep:ready", (event) => {
        const { citations, coverage } = JSON.parse((event as MessageEvent<string>).data) as {
          citations: CitationReport;
          coverage: PacketCoverage;
        };
        setDeep((previous) => ({ status: "ready", sections: previous.sections, citations, coverage }));
      });

      source.addEventListener("deep:error", (event) => {
        const { message, coverage } = JSON.parse((event as MessageEvent<string>).data) as {
          message: string;
          coverage?: PacketCoverage;
        };
        setDeep({ status: "error", sections: [], error: message, coverage });
      });

      source.addEventListener("export", (event) => {
        const state = JSON.parse((event as MessageEvent<string>).data) as ExportState;
        setDeep((previous) => ({ ...previous, export: state }));
      });

      source.addEventListener("expired", () => {
        source.close();
        setConnectionError("This review expired. Start a new review from the home page.");
      });

      source.addEventListener("error", () => {
        setConnectionError(
          source.readyState === EventSource.CLOSED
            ? "This review is unavailable. It may have expired or require sign-in."
            : "Connection interrupted. Reconnecting…",
        );
      });
    },
    [patchFile],
  );

  const start = useCallback(
    async (selected: File[]) => {
      if (!selected.length || uploading) return;
      setUploading(true);
      setUploadNote(null);
      let id: string | null = null;
      try {
        const response = await fetch("/api/jobs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ files: selected.map((file) => ({ name: file.name, size: file.size })) }),
        });
        const created = (await response.json()) as { id?: string; error?: string };
        if (!response.ok || !created.id) throw new Error(created.error ?? "Upload could not start.");

        id = created.id;
        setJobId(id);
        setFiles(
          selected.map((file, index) => ({
            index,
            name: file.name,
            size: file.size,
            status: "awaiting",
            livePoints: [],
          })),
        );
        connect(id);

        const url = new URL(location.href);
        url.searchParams.set("job", id);
        history.replaceState(null, "", url);

        for (let index = 0; index < selected.length; index++) {
          const sent = await fetch(jobUrl(id, `/file/${index}`), {
            method: "PUT",
            headers: { "content-type": "application/pdf" },
            body: selected[index] as File,
          });
          if (!sent.ok) {
            const body = (await sent.json().catch(() => ({}))) as { error?: string };
            patchFile(index, { status: "error", error: body.error ?? "This file could not be uploaded." });
          }
        }

        const sealed = await fetch(jobUrl(id, "/seal"), { method: "POST" });
        if (!sealed.ok) throw new Error("Could not finish the upload.");
      } catch (error) {
        const message = error instanceof Error ? error.message : "Upload failed.";
        if (id) setConnectionError(message);
        else setUploadNote(message);
      } finally {
        setUploading(false);
      }
    },
    [connect, patchFile, uploading],
  );

  useEffect(() => {
    const requested = new URLSearchParams(location.search).get("job");
    if (!requested) return;
    setJobId(requested);
    connect(requested);
    return () => sourceRef.current?.close();
  }, [connect]);

  useEffect(() => () => sourceRef.current?.close(), []);

  return { jobId, files, deep, connectionError, uploadNote, uploading, start };
}
