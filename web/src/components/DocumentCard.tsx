import type { ReactElement } from "react";
import type { Point, Selection, UiFile } from "../types.js";

const RANK: Record<string, number> = {
  money: 0,
  reserves: 1,
  condition: 2,
  insurance: 3,
  exposure: 4,
  use: 5,
  governance: 6,
};

const plural = (count: number, one: string, many = `${one}s`): string =>
  `${count} ${count === 1 ? one : many}`;

function citationLine(point: Point): string {
  if (point.citation === "matched") return "Quotation matched the text on the cited page.";
  if (point.citation) return "Source needs confirmation.";
  return "Provisional result. Source check pending.";
}

function PointRow({
  point,
  pointIndex,
  selected,
  onSelect,
}: {
  point: Point;
  pointIndex: number;
  selected: boolean;
  onSelect: (pointIndex: number, page: number) => void;
}): ReactElement {
  const classes = ["point", point.is_red_flag ? "flag" : "", selected ? "selected" : ""].filter(Boolean).join(" ");

  return (
    <details className={classes} open={selected}>
      <summary
        onClick={(event) => {
          event.preventDefault();
          if (point.page) onSelect(pointIndex, point.page);
        }}
      >
        <span className="title">{point.title || "Untitled point"}</span>
        <span className="chips">
          {point.is_red_flag ? <span className="chip flag">{`Potential ${point.severity}`}</span> : null}
          <span className="chip">{point.category}</span>
        </span>
      </summary>

      <div className="body">
        <p className="fine">{citationLine(point)}</p>
        {point.summary ? <p>{point.summary}</p> : null}
        {point.details ? <p>{point.details}</p> : null}

        {point.quote ? (
          <div className="quote">
            <span className="where">{point.page ? `p.${point.page}` : "page not cited"}</span>
            {point.quote}
          </div>
        ) : (
          <p className="fine">No quotation was cited for this point.</p>
        )}

        {point.figures.length ? (
          <table className="figures">
            <tbody>
              {point.figures.map((figure, index) => (
                <tr key={index}>
                  <td>{figure.label}</td>
                  <td>
                    {figure.value}
                    {figure.basis && figure.basis !== "other" ? ` · ${figure.basis}` : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}

        {point.next_step ? (
          <div className="next">
            <b>What to do next</b>
            {point.next_step}
          </div>
        ) : null}
      </div>
    </details>
  );
}

export interface DocumentCardProps {
  file: UiFile;
  selection: Selection | null;
  onSelect: (pointIndex: number, page: number) => void;
}

export function DocumentCard({ file, selection, onSelect }: DocumentCardProps): ReactElement {
  const result = file.result;
  const points = result ? result.points : file.livePoints.filter(Boolean);
  const coverage = file.coverage ?? result?.coverage;

  const sub = [result?.document_type, coverage ? `${coverage.pages_read} of ${coverage.pages_total} pages with text` : ""]
    .filter(Boolean)
    .join(" · ");

  const ordered = points
    .map((point, index) => ({ point, index }))
    .sort((a, b) => {
      const flag = Number(b.point.is_red_flag) - Number(a.point.is_red_flag);
      if (flag) return flag;
      return (RANK[a.point.category] ?? 9) - (RANK[b.point.category] ?? 9);
    });

  const flags = ordered.filter((entry) => entry.point.is_red_flag);
  const routine = ordered.filter((entry) => !entry.point.is_red_flag);

  return (
    <section className={result ? "card" : "card pending"}>
      <header>
        <h2>{result?.title || file.name}</h2>
        <span className="sub">{sub}</span>
      </header>

      {file.status === "error" ? (
        <>
          <p className="error-line">{file.error ?? "This document could not be read."}</p>
          {file.includedInReview ? (
            <p className="fine">Available source text is included in the packet review.</p>
          ) : null}
        </>
      ) : null}

      {file.status !== "error" && !result ? (
        <>
          <p className="summary">
            {file.livePoints.filter(Boolean).length
              ? `${plural(file.livePoints.filter(Boolean).length, "point")} so far, still reading.`
              : "Reading this document."}
          </p>
          {file.livePoints.filter(Boolean).length ? null : (
            <>
              <div className="skeleton" />
              <div className="skeleton" />
            </>
          )}
        </>
      ) : null}

      {result ? (
        <>
          <p className="summary">
            {`I read ${plural(coverage?.pages_read ?? 0, "page")} of this document. `}
            {ordered.length === 0 ? (
              "This pass found nothing in it to point at."
            ) : flags.length ? (
              <>
                <strong>{`${plural(flags.length, "thing")} ${flags.length === 1 ? "needs" : "need"} your attention`}</strong>
                {routine.length
                  ? `; the other ${routine.length} ${routine.length === 1 ? "is" : "are"} routine.`
                  : "."}
              </>
            ) : (
              `Nothing here was marked as a red flag${
                routine.length
                  ? `; ${routine.length} routine ${routine.length === 1 ? "point is" : "points are"} below`
                  : ""
              }.`
            )}
          </p>
          {coverage?.note ? <p className="fine">{coverage.note}</p> : null}
          {coverage?.unread_pages?.length ? (
            <p className="fine">{`Unread pages: ${coverage.unread_pages.join(", ")}`}</p>
          ) : null}
          {coverage?.sparse_pages?.length ? (
            <p className="fine">{`Sparse text only on pages ${coverage.sparse_pages.join(", ")}`}</p>
          ) : null}
        </>
      ) : null}

      {flags.map(({ point, index }) => (
        <PointRow
          key={index}
          point={point}
          pointIndex={index}
          selected={selection?.fileIndex === file.index && selection.pointIndex === index}
          onSelect={onSelect}
        />
      ))}

      {routine.length ? (
        <>
          <div className="divider">These are details you must know about</div>
          {routine.map(({ point, index }) => (
            <PointRow
              key={index}
              point={point}
              pointIndex={index}
              selected={selection?.fileIndex === file.index && selection.pointIndex === index}
              onSelect={onSelect}
            />
          ))}
        </>
      ) : null}
    </section>
  );
}
