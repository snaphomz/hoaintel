import type { ReactElement } from "react";
import type { UiFile } from "../types.js";
import { DeepPanel } from "./DeepPanel.js";
import type { UiDeep } from "../types.js";

const MARK: Record<string, string> = {
  ready: "✓",
  error: "!",
  queued: "○",
  uploading: "↑",
  awaiting: "○",
  extracting: "…",
  vision: "…",
  analyzing: "…",
};

const shortName = (name: string): string => name.replace(/\.pdf$/i, "").replace(/_/g, " ").slice(0, 34);

function metaLabel(status: string): string {
  if (status === "ready") return "";
  if (status === "error") return "failed";
  return status;
}

export interface RailProps {
  files: UiFile[];
  deep: UiDeep;
  connectionError: string | null;
  jobId: string | null;
}

export function Rail({ files, deep, connectionError, jobId }: RailProps): ReactElement {
  return (
    <aside className="rail">
      <div className="rail-head">Documents</div>
      <ol className="rail-list">
        {files.map((file) => {
          const flags = file.result ? file.result.points.filter((point) => point.is_red_flag).length : 0;
          const meta =
            file.status === "ready"
              ? flags
                ? `${flags} flag${flags === 1 ? "" : "s"}`
                : "no flags"
              : metaLabel(file.status);
          return (
            <li className="row" data-state={file.status} key={file.index}>
              <span className="mark">{MARK[file.status] ?? "·"}</span>
              <span className="name" title={file.name}>
                {shortName(file.name)}
              </span>
              <span className="meta">{meta}</span>
            </li>
          );
        })}
      </ol>

      <div className="rail-head split">Deep review</div>
      <DeepPanel deep={deep} connectionError={connectionError} jobStarted={files.length > 0} jobId={jobId} />
    </aside>
  );
}
