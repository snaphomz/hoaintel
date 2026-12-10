"""Render an existing TypeScript run with HOAIntel's buyer PDF exporter."""

import argparse
from collections import Counter
from datetime import date
from io import BytesIO
import json
from pathlib import Path

from pypdf import PdfReader

from render_pdf import render_buyer_pdf
from schemas import parse_report


def export(run: Path, generated: str) -> bytes:
    analysis = parse_report((run / "analysis.json").read_text(encoding="utf-8"))
    report = analysis.model_dump(mode="json")
    for finding in report["findings"]:
        if finding["classification"] == "non_compliant" and finding["requirement_type"] == "law":
            # A quoted historical record can support a potential concern, but quote matching
            # alone cannot establish a current legal violation in this buyer preview.
            finding["classification"] = "potential_legal_conflict"
    metrics = json.loads((run / "metrics.json").read_text(encoding="utf-8"))
    extracts = json.loads((run / "extracted.json").read_text(encoding="utf-8"))
    checked = {
        (item["filename"], item["page"], item["quote"]): item["confirmed"]
        for item in metrics["citations"]
    }

    def verification_item(source):
        filename, page, quote = (source.get(key) for key in ("filename", "page", "quote"))
        match = checked.get((filename, page, quote))
        status = "unverifiable" if match is None else "confirmed" if match else "not_found"
        return {"filename": filename, "claimed_page": page, "found_on_page": page if match else 0,
                "status": status, "method": "exact" if match else "none"}

    items = [
        dict(verification_item(source), finding_index=index, evidence_index=position,
             rule_id=finding.get("rule_id"))
        for index, finding in enumerate(report["findings"])
        for position, source in enumerate(finding.get("evidence", []))
    ]
    supplemental = [
        dict(verification_item(source), section=section, row=row, evidence_index=position)
        for section in ("conflicts", "buyer_rules", "key_figures")
        for row, entry in enumerate(report.get(section, []))
        for position, source in enumerate([entry] if section == "key_figures" else entry.get("evidence", []))
    ]
    counts = dict(Counter(item["status"] for item in items))
    documents = [{"filename": doc["filename"], "pages": len(doc["pages"])} for doc in extracts]
    result = {
        "report": report,
        "meta": {
            "documents": documents,
            "total_pages": sum(doc["pages"] for doc in documents),
            "coverage": metrics.get("coverage"),
        },
        "verification": {"total_evidence_items": len(items), "counts": counts, "items": items,
                         "supplemental_items": supplemental},
    }
    return render_buyer_pdf(result, generated=generated)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run", type=Path)
    parser.add_argument("--generated", default=date.today().isoformat())
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    data = export(args.run, args.generated)
    page_count = len(PdfReader(BytesIO(data)).pages)
    print(f"Rendered {page_count} pages ({len(data):,} bytes)")
    if args.output:
        if page_count != 10:
            raise SystemExit("This buyer deliverable requires exactly 10 pages.")
        args.output.parent.mkdir(parents=True, exist_ok=True)
        with args.output.open("xb") as output:
            output.write(data)
