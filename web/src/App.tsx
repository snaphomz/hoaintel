import { useState, type FormEvent, type ReactElement } from "react";
import { artifactUrl, isHostedDemo } from "./api.js";
import { DocumentCard } from "./components/DocumentCard.js";
import { DropZone } from "./components/DropZone.js";
import { Rail } from "./components/Rail.js";
import { Viewer } from "./components/Viewer.js";
import type { Selection } from "./types.js";
import { useJob } from "./useJob.js";

/** Email is not served by the AWS controller yet (§5.1). Hidden until it is, not left to 404. */
const EMAIL_AVAILABLE = false;

export function App(): ReactElement {
  const job = useJob();
  const [selection, setSelection] = useState<Selection | null>(null);
  const [emailNote, setEmailNote] = useState("");
  const [to, setTo] = useState("");
  const [sending, setSending] = useState(false);
  const [downloadError, setDownloadError] = useState("");

  const done = job.files.filter((file) => file.status === "ready").length;
  const pageCount = job.files.reduce((total, file) => total + (file.coverage?.pages_total ?? 0), 0);
  // The report is served by the controller once it exists: a 302 to a signed S3 URL. Nothing else is
  // linked until the export has landed, so the button cannot point at a report that is not there yet.
  const pdf = job.deep.status === "ready" && job.jobId ? `/api/jobs/${job.jobId}/report` : null;

  async function sendEmail(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!job.jobId) return;
    setSending(true);
    setEmailNote("Preparing…");
    const response = await fetch(`/api/jobs/${job.jobId}/email`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to }),
    }).catch(() => null);
    const body = (await response?.json().catch(() => ({}))) as { delivered?: boolean; reason?: string; error?: string };
    setSending(false);
    if (!response?.ok) {
      setEmailNote(body?.error ?? "Email could not be prepared.");
      return;
    }
    setEmailNote(body.delivered ? `Sent to ${to}.` : (body.reason ?? "Saved as an email file; nothing was sent."));
  }

  return (
    <>
      <header className="top">
        <div className="brand">
          HOAIntel<span>packet review</span>
        </div>
        <div className="counts">
          {job.files.length ? `${done}/${job.files.length} documents · ${pageCount} pages` : ""}
        </div>
      </header>

      <main className="layout">
        <Rail files={job.files} deep={job.deep} connectionError={job.connectionError} jobId={job.jobId} />

        <section className="stage">
          {job.files.length === 0 ? (
            <DropZone onFiles={job.start} note={job.uploadNote} uploading={job.uploading} />
          ) : null}

          <div className="cards">
            {job.files.map((file) => (
              <DocumentCard
                key={file.index}
                file={file}
                selection={selection}
                onSelect={(pointIndex, page) => setSelection({ fileIndex: file.index, pointIndex, page })}
              />
            ))}
          </div>

          {pdf ? (
            <div className="actions">
              {isHostedDemo ? (
                <button className="primary" onClick={() => {
                  setDownloadError("");
                  void artifactUrl(pdf).then((url) => location.assign(url), () => setDownloadError("The report could not be downloaded."));
                }}>Download the report</button>
              ) : <a className="primary" href={pdf} download="hoaintel-review.pdf">Download the report</a>}
              {downloadError && <p role="alert">{downloadError}</p>}
              {EMAIL_AVAILABLE ? (
              <form className="email" onSubmit={sendEmail}>
                <input
                  type="email"
                  placeholder="you@example.com"
                  value={to}
                  onChange={(event) => setTo(event.target.value)}
                  required
                />
                <button type="submit" disabled={sending}>
                  Email a copy
                </button>
              </form>
              ) : null}
              <p className="fine">{emailNote}</p>
            </div>
          ) : null}

          <p className="disclaimer">
            This reads what the documents say and cannot inspect the property. It is not legal advice.
          </p>
        </section>

        <Viewer
          jobId={job.jobId}
          file={selection ? job.files[selection.fileIndex] : undefined}
          selection={selection}
        />
      </main>
    </>
  );
}
