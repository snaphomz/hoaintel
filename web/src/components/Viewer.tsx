import { useEffect, useState, type ReactElement, type ReactNode } from "react";
import { apiFetch, artifactUrl, isHostedDemo } from "../api.js";
import type { Selection, UiFile } from "../types.js";

export interface ViewerProps {
  jobId: string | null;
  file?: UiFile;
  selection: Selection | null;
}

function HostedPage({ svg, page }: { svg: string; page: string }): ReactElement {
  const [source, setSource] = useState("");
  const [fullSize, setFullSize] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    let objectUrl: string | undefined;
    void apiFetch(svg, { signal: abort.signal }).then(async (response) => {
      if (!response.ok) throw new Error("Evidence is unavailable.");
      const blob = await response.blob();
      if (abort.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob);
      setSource(objectUrl);
    }).catch(() => { if (!abort.signal.aborted) setFailed(true); });
    void artifactUrl(page, abort.signal).then((url) => {
      if (!abort.signal.aborted) setFullSize(url);
    }).catch(() => {});
    return () => {
      abort.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [svg, page]);
  return <>
    {fullSize && <a href={fullSize} target="_blank" rel="noopener noreferrer">Open full size</a>}
    {source ? <object data={source} type="image/svg+xml" className="page-frame" /> :
      <p className="fine">{failed ? "This evidence page is unavailable." : "Loading cited page…"}</p>}
  </>;
}

export function Viewer({ jobId, file, selection }: ViewerProps): ReactElement {
  let label = "Page";
  let body: ReactNode = (
    <p className="fine">Select a point to view its cited page.</p>
  );
  let openHref: string | null = null;

  if (selection && file) {
    const point = file.result?.points[selection.pointIndex];
    if (!file.result) {
      label = "Page";
      body = <p className="fine">The page appears once this document finishes.</p>;
    } else if (!point?.page || point.page > (file.coverage?.pages_total ?? 0)) {
      label = "Source page unavailable";
      body = <p className="fine">This point needs a valid source page.</p>;
    } else if (jobId) {
      label = `Page ${point.page} · ${file.name}`;
      const url = `/api/jobs/${jobId}/document/${file.index}/point/${selection.pointIndex}/page.svg`;
      openHref = `/api/jobs/${jobId}/document/${file.index}/page/${point.page}`;
      // An <object> loads the SVG as a document, so its embedded page image and the
      // highlight both render. An <img> element would not paint it in this browser.
      body = isHostedDemo ? <HostedPage key={url} svg={url} page={openHref} /> : (
        <object data={`${url}?t=${selection.pointIndex}`} type="image/svg+xml" className="page-frame">
          <p className="fine">The page could not be shown here. Use Open full size.</p>
        </object>
      );
      if (isHostedDemo) openHref = null;
    }
  }

  return (
    <aside className="viewer">
      <div className="viewer-head">
        <span>{label}</span>
        {openHref ? (
          <a href={openHref} target="_blank" rel="noopener">
            Open full size
          </a>
        ) : null}
      </div>
      <div className="viewer-body">{body}</div>
    </aside>
  );
}
