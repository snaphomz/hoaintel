import { useState, type ReactElement, type ReactNode } from "react";
import { isHostedDemo } from "../api.js";
import type { PacketCoverage, UiDeep } from "../types.js";

const SECTION_LABEL: Record<string, string> = {
  association: "Association",
  packet: "Packet",
  documents_reviewed: "Documents",
  key_figures: "Key figures",
  buyer_rules: "Rules",
  findings: "Findings",
  missing_evidence: "Missing evidence",
  conflicts: "Conflicts",
  legal_conflicts: "Legal review",
  checks_not_applicable: "Not applicable",
  limitations: "Limitations",
};

function CoverageNotice({ coverage }: { coverage?: PacketCoverage }): ReactElement | null {
  if (!coverage?.partial) return null;
  return (
    <div className="verdict">
      <b>Partial packet coverage</b>
      <ul>
        {coverage.documents.map((doc, index) => (
          <li key={index}>
            {doc.error
              ? `${doc.filename} was excluded. ${doc.error}`
              : [
                  doc.unread_pages.length
                    ? `${doc.filename} has unread pages ${doc.unread_pages.join(", ")}.`
                    : "",
                  doc.sparse_pages.length
                    ? `${doc.filename} has sparse text and no confirmed image reading on pages ${doc.sparse_pages.join(", ")}.`
                    : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
          </li>
        ))}
      </ul>
    </div>
  );
}

function RetryButton({ jobId, label }: { jobId: string; label: string }): ReactElement {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <>
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          const response = await fetch(`/api/jobs/${jobId}/deep/retry`, { method: "POST" }).catch(() => null);
          if (!response?.ok) {
            const body = (await response?.json().catch(() => ({}))) as { error?: string };
            setError(body?.error ?? "Retry could not start.");
            setBusy(false);
          }
        }}
      >
        {label}
      </button>
      {error ? <p className="error-line">{error}</p> : null}
    </>
  );
}

export interface DeepPanelProps {
  deep: UiDeep;
  connectionError: string | null;
  jobStarted: boolean;
  jobId: string | null;
}

export function DeepPanel({ deep, connectionError, jobStarted, jobId }: DeepPanelProps): ReactElement {
  const children: ReactNode[] = [];

  if (connectionError) {
    children.push(
      <p className="error-line" key="connection">
        {connectionError}
      </p>,
    );
  }

  if (deep.status === "idle") {
    if (jobStarted && !connectionError) children.push(<p key="waiting">Waiting for the packet.</p>);
  } else if (deep.status === "running") {
    children.push(<p key="running">Reviewing the available source pages.</p>);
    children.push(
      <ol key="sections">
        {deep.sections.map((section) => (
          <li className="done" key={section}>
            {SECTION_LABEL[section] ?? section}
          </li>
        ))}
      </ol>,
    );
  } else if (deep.status === "ready") {
    children.push(<CoverageNotice key="coverage" coverage={deep.coverage} />);

    const citations = deep.citations;
    if (citations) {
      const incomplete = citations.findings.filter(({ matched, total }) => !total || matched < total);
      children.push(
        <div className="verdict" key="citations">
          <b>{`${citations.confirmed} quotations matched the native PDF text`}</b>
          <p>{`${incomplete.length} of ${citations.findings.length} findings have missing or unconfirmed source evidence.`}</p>
          {citations.ocrUnconfirmed ? (
            <p className="fine">{
              `${citations.ocrUnconfirmed} quotations were read from a page image by OCR. They are in the document, but no text layer can confirm them.`
            }</p>
          ) : null}
          <details>
            <summary>Evidence by finding</summary>
            <ul>
              {citations.findings.map(({ title, matched, total }, index) => (
                <li key={index}>
                  {`${title} — ${total ? `${matched}/${total} quotes matched` : "No citation supplied"}`}
                </li>
              ))}
            </ul>
          </details>
        </div>,
      );
    }

    if (deep.export?.status === "error") {
      children.push(
        <p className="error-line" key="export-error">
          {deep.export.error}
        </p>,
      );
      if (jobId && !isHostedDemo) children.push(<RetryButton key="retry-export" jobId={jobId} label="Retry PDF export" />);
    } else if (!deep.export || deep.export.status === "rendering") {
      children.push(
        <p className="fine" key="rendering">
          Rendering the PDF…
        </p>,
      );
    }
  } else if (deep.status === "error") {
    children.push(<CoverageNotice key="coverage" coverage={deep.coverage} />);
    children.push(
      <p className="error-line" key="error">
        {deep.error ?? "The packet review failed."}
      </p>,
    );
    if (jobId && !isHostedDemo) children.push(<RetryButton key="retry" jobId={jobId} label="Retry packet review" />);
  }

  return <div className="deep">{children.filter(Boolean)}</div>;
}
