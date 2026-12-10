"""Build the bounded buyer PDF from a finished result without calling the model."""

from dataclasses import dataclass, replace
from html import escape
from io import BytesIO
import re

from pypdf import PdfReader
from reportlab.lib import colors
from reportlab.lib.enums import TA_LEFT
from reportlab.lib.pagesizes import letter
from reportlab.lib.styles import ParagraphStyle
from reportlab.platypus import (
    KeepTogether, LongTable, Paragraph, SimpleDocTemplate, Spacer, TableStyle,
)
from reportlab.platypus.doctemplate import LayoutError

MAX_PAGES = 10
_INK = colors.HexColor("#173046")
_MUTED = colors.HexColor("#465D70")
_ACCENT = colors.HexColor("#12655E")
_RULE = colors.HexColor("#D5E1E7")
_TOPICS = {
    "money": "Financial strength and operating expenses",
    "reserves": "Reserves and assessment risk",
    "law": "Legal compliance and outdated provisions",
    "use": "Homeowner restrictions",
    "architecture": "Architecture and document conflicts",
    "governance": "Governance, elections and enforcement",
    "risk": "Insurance, litigation and property condition",
}
_STATUS = {
    "potential_legal_conflict": "Potential legal conflict",
    "document_conflict": "Document conflict",
    "superseded_provision": "Historical or superseded provision",
    "homeowner_restriction": "Governing-document requirement",
    "compliant": "Check met",
    "non_compliant": "Check not met",
    "insufficient_evidence": "Insufficient evidence",
}
_SEVERITY = {"high": 3, "medium": 2, "low": 1}
_ACTION_GROUPS = (
    ("Financial records", r"budget|financial statement|ledger|aging|receivable|monthly financial"),
    ("Reserves and assessments", r"reserve|special assessment|repair fund"),
    ("Insurance and claims", r"insurance|fidelity|litigation|resale|claims"),
    ("Rules and board records", r"amendment|policy|policies|minutes|enforcement|election|notice|guideline|rules|board"),
    ("Property and transaction records", r"."),
)
_USE_TOPICS = (
    ("short_stays", r"short.term|transient"),
    ("leasing", r"\b(?:rent\w*|leas\w*)\b"),
    ("vehicles", r"park|garage|vehicles?|boats?"),
    ("pets", r"pets?|animals?"),
    ("solar", r"solar"),
    ("antennas", r"antenna|satellite"),
    ("signs", r"signs?\b"),
    ("landscaping", r"landscap|vegetation|trees?\b"),
    ("approvals", r"architectural|appeal|improvements?"),
)
_FIGURES = (
    ("dues", r"regular (?:monthly )?assessment per unit|(?:regular|monthly) dues|^monthly assessment"),
    ("income", r"budgeted (?:annual |membership )?assessment (?:income|revenue)"),
    ("expense", r"(?:total|annual|budgeted) (?:operating )?expenses?\b"),
    ("allocation", r"reserve allocation as|reserve allocation percentage"),
    ("contribution", r"budgeted (?:annual )?reserve contribution"),
    ("balance", r"projected reserve (?:cash )?balance|anticipated reserve balance"),
    ("funding", r"percent funded|funded percentage"),
    ("special", r"^(?:scheduled )?special assessments?(?: \(|$)|special assessments? (?:scheduled|already)"),
    ("insurance", r"master (?:building|property) policy|fidelity bond coverage"),
)
_STYLE = {
    "kicker": ParagraphStyle("kicker", fontName="Helvetica-Bold", fontSize=9.5, leading=13,
                             textColor=_ACCENT, spaceAfter=9, keepWithNext=True),
    "title": ParagraphStyle("title", fontName="Helvetica-Bold", fontSize=26, leading=30,
                            textColor=_INK, spaceAfter=8, keepWithNext=True),
    "heading": ParagraphStyle("heading", fontName="Helvetica-Bold", fontSize=16, leading=20,
                              textColor=_INK, spaceBefore=14, spaceAfter=9, keepWithNext=True),
    "card": ParagraphStyle("card", fontName="Helvetica-Bold", fontSize=11.5, leading=15,
                           textColor=_INK, spaceAfter=3, keepWithNext=True),
    "body": ParagraphStyle("body", fontName="Helvetica", fontSize=10.5, leading=14.4,
                           textColor=_INK, alignment=TA_LEFT, spaceAfter=5),
    "meta": ParagraphStyle("meta", fontName="Helvetica", fontSize=9.2, leading=12.5,
                           textColor=_MUTED, spaceAfter=3),
}


class PdfExportError(RuntimeError):
    """A valid buyer PDF could not be produced."""


@dataclass(frozen=True)
class Item:
    section: str
    title: str
    body: str
    label: str
    citations: tuple[str, ...]
    authority: str = ""
    rank: int = 0
    topic: str = ""
    gap: str = ""


def _text(value) -> str:
    return " ".join(str(value or "").split())


def _topic(title: str) -> str:
    matches = []
    for name, pattern in _USE_TOPICS:
        if match := re.search(pattern, title, re.I):
            matches.append((match.start(), name))
    if matches:
        return min(matches)[1]
    return re.sub(r"[^a-z0-9]+", " ", title.casefold()).strip()


def _citations(entries) -> tuple[str, ...]:
    return tuple(dict.fromkeys(
        f"{entry['filename']}, PDF p. {entry['page']}"
        for entry in entries
        if entry.get("filename") and isinstance(entry.get("page"), int) and entry["page"] > 0
    ))


def _finding_section(entry: dict, title: str) -> str:
    category = entry.get("category")
    if category in ("condition", "insurance", "exposure"):
        return "risk"
    if category == "governance" and re.search(r"elect|quorum|meeting|disciplin|fine", title, re.I):
        return "governance"
    if entry.get("classification") in ("potential_legal_conflict", "superseded_provision"):
        return "law"
    if entry.get("classification") == "document_conflict":
        return "architecture"
    return category if category in _TOPICS else "governance"


def _items(result: dict) -> list[Item]:
    report = result.get("report") or {}
    checks = result.get("verification") or {}
    failed_sources = {
        (item.get("finding_index"), item.get("evidence_index"))
        for item in checks.get("items", []) if item.get("status") != "confirmed"
    }
    confirmed = {
        (item.get("finding_index"), item.get("evidence_index")) for item in checks.get("items", [])
        if item.get("status") == "confirmed"
    }
    conflict_sources = {
        (item.get("row"), item.get("evidence_index"))
        for item in checks.get("supplemental_items", [])
        if item.get("section") == "conflicts" and item.get("status") != "confirmed"
    }
    rule_sources = {
        (item.get("row"), item.get("evidence_index"))
        for item in checks.get("supplemental_items", [])
        if item.get("section") == "buyer_rules" and item.get("status") != "confirmed"
    }
    law_by_id = {entry.get("finding"): entry for entry in report.get("legal_conflicts", [])
                 if entry.get("finding")}
    items = []
    for index, entry in enumerate(report.get("findings", [])):
        title = _text(entry.get("rule_title"))
        body = _text(entry.get("means") or entry.get("why_it_matters"))
        evidence = entry.get("evidence") or []
        citations = _citations(evidence)
        classification = entry.get("classification")
        status = entry.get("status")
        law = law_by_id.get(entry.get("rule_id"), {})
        if not title or not body or not citations or status == "not_applicable":
            continue
        if classification == "document_conflict" and report.get("conflicts"):
            continue  # use the comparison records with both sources
        section = _finding_section(entry, title)
        if status == "insufficient_information" and classification in ("", None, "insufficient_evidence"):
            if section != "risk" or re.search(r"delinquency|evacuation|occupancy", title, re.I):
                continue  # combine evidence gaps in the closing checklist
        if section in ("money", "reserves") and "allocation" in title.casefold():
            continue  # show the sourced ratio once in the figures table
        label = _STATUS.get(classification, {
            "fail": "Check not met", "pass": "Check met",
            "insufficient_information": "Insufficient evidence",
        }.get(status, "Document finding"))
        if law and classification in ("", None):
            label = "Potential legal conflict"
        positions = {(index, position) for position in range(len(evidence))}
        weak = bool(positions & failed_sources)
        evidence_numbers = set().union(*(
            _numeric_tokens(_text(source.get("quote")))
            for position, source in enumerate(evidence) if (index, position) in confirmed
        ))
        figures_need_confirmation = bool(_numeric_tokens(f"{title} {body}") - evidence_numbers)
        if classification == "non_compliant" and entry.get("requirement_type") == "law":
            label = "Potential legal conflict"
        if status in ("pass", "fail") and (weak or not positions <= confirmed or figures_need_confirmation):
            label = "Source needs confirmation"
        if weak and label not in ("Source needs confirmation", "Insufficient evidence"):
            label += " / source needs confirmation"
        if figures_need_confirmation and label != "Source needs confirmation":
            label += " / figures or dates need confirmation"
        rank = 3 * _SEVERITY.get(entry.get("severity"), 0)
        rank += 3 if law or label == "Potential legal conflict" else 1
        if weak or not positions <= confirmed or figures_need_confirmation:
            rank = min(rank, 7)
        authority = _text(law.get("law") or entry.get("authority"))
        if label == "Insufficient evidence":
            rank = min(rank, 7)
            if entry.get("requirement_type") == "lender" or re.search(
                r"Fannie Mae|Freddie Mac|HUD Handbook", authority, re.I
            ):
                authority = ""  # emphasize the unknown actual condition, independent of loan program
        gap = _text(entry.get("does_not_establish"))
        if classification in ("informational", "compliant") or len(gap) > 250:
            gap = ""
        items.append(Item(section, title, body, label, citations, authority, rank, _topic(title), gap))

    for index, entry in enumerate(report.get("conflicts", [])):
        title = _text(entry.get("description"))
        evidence = entry.get("evidence") or []
        citations = _citations(evidence)
        if title and len(citations) >= 2:
            parts = [_text(entry.get(key)) for key in ("resolution", "homeowner_impact")]
            if _text(entry.get("missing_information")):
                parts.append("Verify " + _text(entry["missing_information"]).rstrip(".") + ".")
            label = "Document comparison"
            if any((index, position) in conflict_sources for position in range(len(evidence))):
                label += " / source needs confirmation"
            topic = _topic(title)
            if topic == "antennas":
                legal = next((item for item in items if item.topic == topic
                              and item.label.startswith("Potential legal conflict")
                              and set(citations) <= set(item.citations)), None)
                if legal and len(title) <= 260:
                    items[items.index(legal)] = replace(legal, title=title)
                    continue
            if topic == "pets" and any(
                set(citations) <= set(_citations(rule.get("evidence") or [rule]))
                and "leash" in _text(rule.get("rule_text")).casefold()
                and "fenced" in _text(rule.get("rule_text")).casefold()
                for rule in report.get("buyer_rules", []) if _topic(_text(rule.get("topic"))) == topic
            ):
                continue  # the ownership entry already compares both sources and retains the pet limit
            rank = 8 if topic in ("antennas", "signs", "vehicles", "approvals") else 5
            if any((index, position) in conflict_sources for position in range(len(evidence))):
                rank = min(rank, 7)
            items.append(Item("architecture", title, " ".join(filter(None, parts)), label, citations,
                              rank=rank, topic=topic))

    for index, entry in enumerate(report.get("buyer_rules", [])):
        evidence = entry.get("evidence") or []
        citations = _citations(evidence or [entry])
        title, body = _text(entry.get("topic")), _text(entry.get("rule_text"))
        if not (title and body and citations) or entry.get("permission") == "not_specified":
            continue
        topic = _topic(title)
        section = "architecture" if topic in ("solar", "antennas", "signs", "landscaping", "approvals") else "use"
        label = _text(entry.get("permission")).replace("_", " ").capitalize() or "Governing-document restriction"
        if any((index, position) in rule_sources for position in range(len(evidence))):
            label += " / source needs confirmation"
        rank = 5 if topic in ("leasing", "short_stays", "vehicles", "pets", "approvals") else 3
        if topic in ("solar", "antennas", "signs") and any(
            item.topic == topic and set(citations) <= set(item.citations) for item in items
        ):
            continue
        items.append(Item(section, title, body, label, citations, rank=rank, topic=topic))
    return sorted(items, key=lambda item: -item.rank)


def _numeric_tokens(text: str) -> set[str]:
    return {value.replace(",", "").replace(" ", "")
            for value in re.findall(r"(?<!\w)-?\d[\d,]*(?:\.\d+)?(?:\s*%)?", text)}


def _figures(result: dict) -> dict[str, list[tuple[str, str, str]]]:
    report = result.get("report") or {}
    figures = report.get("key_figures") or []
    fiscal_years = {}
    for document in report.get("documents_reviewed", []):
        period = _text(document.get("period"))
        years = set(re.findall(r"\b20\d{2}\b", period))
        if re.search(r"\bfiscal year\b|^FY\b", period, re.I) and len(years) == 1:
            fiscal_years[document.get("filename")] = years.pop()
    flagged = {item["row"] for item in (result.get("verification") or {}).get("supplemental_items", [])
               if item.get("section") == "key_figures" and item.get("status") != "confirmed"}
    groups: dict[str, list[tuple[str, str, str]]] = {"money": [], "reserves": [], "risk": []}
    selected: set[int] = set()
    for key, pattern in _FIGURES:
        candidates = []
        for index, entry in enumerate(figures):
            label, value = _text(entry.get("label")), _text(entry.get("value"))
            cites = _citations([entry])
            if (cites and 0 < len(value) <= 170 and len(label) <= 150
                    and not re.search(r"\bhistorical\b|\bprior (?:year|period)\b", label, re.I)
                    and re.search(pattern, label, re.I)):
                numbers = _numeric_tokens(value)
                unsupported = not numbers or not numbers <= _numeric_tokens(_text(entry.get("quote")))
                candidates.append((index in flagged or unsupported, "monthly" in label.casefold() and key != "dues",
                                   index, label, value, cites[0], entry.get("basis")))
        if candidates:
            weak, _, index, label, value, cite, basis = min(candidates)
            if index in selected:
                continue
            selected.add(index)
            if year := fiscal_years.get(figures[index].get("filename")):
                cite += f"\nSource fiscal year {year}"
            if weak:
                basis = f"{basis.capitalize()} / source needs confirmation" if basis and basis != "other" else "Source needs confirmation"
            else:
                basis = basis.capitalize() if basis and basis != "other" else ""
            section = "money" if key in ("dues", "income", "expense") else "risk" if key == "insurance" else "reserves"
            groups[section].append((label, value + (f"\n{basis}" if basis else ""), cite))
    return groups


def _actions(report: dict, limit: int) -> list[tuple[str, str]]:
    groups: dict[str, list[str]] = {}
    for item in report.get("missing_evidence", []):
        name = _text(item.get("item"))
        if not name or len(name) > 135:
            continue
        group = next((label for label, pattern in _ACTION_GROUPS if re.search(pattern, name, re.I)),
                     _ACTION_GROUPS[-1][0])
        entries = groups.setdefault(group, [])
        if name.casefold() not in {value.casefold() for value in entries} and len(entries) < limit:
            entries.append(name)
    return [(label, "; ".join(groups[label])) for label, _ in _ACTION_GROUPS if label in groups]


def _p(text: str, style: str = "body") -> Paragraph:
    return Paragraph(escape(text).replace("\n", "<br/>"), _STYLE[style])


def _card(item: Item, compact: bool) -> list:
    parts = [_p(item.title, "card"), _p(item.label, "meta")]
    if item.body:
        parts.append(_p(item.body))
    if item.gap:
        parts.append(_p(item.gap, "meta"))
    if item.authority:
        parts.append(_p(item.authority, "meta"))
    parts.extend(_p(cite, "meta") for cite in item.citations)
    parts.append(Spacer(1, 11 if not compact else 6))
    return parts


def _table(rows: list[tuple[str, str, str]]) -> LongTable:
    values = [[_p(label, "meta") for label in ("Figure", "Amount and basis", "Source")]]
    values.extend([_p(label), _p(value), _p(source, "meta")] for label, value, source in rows)
    table = LongTable(values, colWidths=[175, 148, 181], repeatRows=1, hAlign="LEFT")
    table.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#EBF3F4")),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LINEBELOW", (0, 0), (-1, -1), .4, _RULE),
        ("TOPPADDING", (0, 0), (-1, -1), 6),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
    ]))
    return table


def _footer(canvas, doc):
    canvas.saveState()
    canvas.setStrokeColor(_RULE)
    canvas.line(48, 42, 564, 42)
    canvas.setFillColor(_MUTED)
    canvas.setFont("Helvetica", 9)
    canvas.drawString(48, 27, "HOAIntel / Buyer due diligence")
    canvas.drawRightString(564, 27, f"Page {doc.page}")
    canvas.restoreState()


def _evidence_cards(result: dict) -> list[list]:
    """Expand the brief with the finding analysis and page-specific source text."""
    report = result.get("report") or {}
    verified = {
        (entry.get("finding_index"), entry.get("evidence_index")): entry.get("status")
        for entry in (result.get("verification") or {}).get("items", [])
    }
    cards = []
    for index, finding in enumerate(report.get("findings", [])):
        title = _text(finding.get("rule_title"))
        if not title or not any(entry.get("quote") for entry in finding.get("evidence", [])):
            continue
        parts = [_p(title, "card")]
        fields = (
            ("", "means"), ("Why it matters", "why_it_matters"),
            ("Authority and scope", "authority"), ("Applicability", "applicability"),
            ("Effective date", "legal_effective_date"), ("Timing", "temporal_context"),
            ("Calculation", "calculation"), ("Evidence gap", "missing_information"),
            ("Next step", "next_action"),
        )
        seen = set()
        for label, key in fields:
            value = _text(finding.get(key))
            if value and value not in seen:
                parts.append(_p(f"{label}: {value}" if label else value))
                seen.add(value)
        for position, entry in enumerate(finding.get("evidence", [])):
            quote = entry.get("quote")
            source = _citations([entry])
            if quote and source:
                qualification = ("" if verified.get((index, position)) == "confirmed"
                                 else " (quotation needs confirmation)")
                parts.append(_p(f'“{quote}” — {source[0]}{qualification}', "meta"))
        parts.append(Spacer(1, 9))
        cards.append(parts)

    checks = {
        (entry.get("row"), entry.get("evidence_index")): entry.get("status")
        for entry in (result.get("verification") or {}).get("supplemental_items", [])
        if entry.get("section") == "buyer_rules"
    }
    for index, entry in enumerate(report.get("buyer_rules", [])):
        quoted_sources = []
        for position, evidence in enumerate(entry.get("evidence", [])):
            source = _citations([evidence])
            if source and evidence.get("quote"):
                qualification = ("" if checks.get((index, position)) == "confirmed"
                                 else " (quotation needs confirmation)")
                quoted_sources.append(_p(f'“{evidence["quote"]}” — {source[0]}{qualification}', "meta"))
        if not quoted_sources:
            continue
        cards.append([_p(_text(entry.get("topic")), "card"), _p(_text(entry.get("rule_text"))),
                      *quoted_sources, Spacer(1, 6)])
    return cards


def _page_ranges(pages: list[int]) -> str:
    ranges = []
    for page in sorted(set(pages)):
        if ranges and page == ranges[-1][1] + 1:
            ranges[-1][1] = page
        else:
            ranges.append([page, page])
    return ", ".join(str(first) if first == last else f"{first}–{last}" for first, last in ranges)


def _coverage_notes(meta: dict) -> list:
    """Name the gaps the pipeline could not read, so the buyer is never misled by silence."""
    coverage = meta.get("coverage") or {}
    if not coverage.get("partial"):
        return []
    notes = [_p("Partial packet coverage", "heading")]
    for doc in coverage.get("documents", []):
        filename = doc["filename"]
        if doc.get("error"):
            notes.append(_p(f'{filename} was excluded. {doc["error"]}', "meta"))
            continue
        if doc.get("unread_pages"):
            notes.append(_p(f'{filename}: unread pages {_page_ranges(doc["unread_pages"])}.', "meta"))
        if doc.get("sparse_pages"):
            notes.append(_p(f'{filename}: sparse text only on pages {_page_ranges(doc["sparse_pages"])}.', "meta"))
    return notes


def _layout(result: dict, items: list[Item], figures: dict, online_url: str, limit: int, generated: str,
            evidence_cards: list[list] | None = None) -> bytes:
    report = result.get("report") or {}
    meta = result.get("meta") or {}
    association = _text(report.get("association")) or "HOA document review"
    doc_count = len(meta.get("documents") or report.get("documents_reviewed") or [])
    pages = meta.get("total_pages") or 0
    title = association if len(association) <= 200 else "HOA document review"
    date = _text(meta.get("analysis_date") or generated[:10])
    scope = f"{doc_count} source {'file' if doc_count == 1 else 'files'}"
    if pages:
        scope += f" / {pages} source pages"
    if date:
        scope += f" / Reviewed {date}"
    story = [_p("BUYER DUE DILIGENCE", "kicker"), _p(title, "title"), _p(scope, "meta")]
    story.extend(_coverage_notes(meta))
    overview = _text((report.get("packet") or {}).get("assessment"))
    if len(overview) > 375:
        overview = re.split(r"(?<=[.!?])\s+(?=[A-Z])", overview, maxsplit=1)[0]
    if overview and len(overview) <= 375:
        story.append(_p(overview))
    missing = " ".join(_text(entry.get("item")).casefold()
                       for entry in report.get("missing_evidence", []))
    if not figures["money"] and "budget" in missing and "reserve study" in missing:
        story.append(_p("The supplied records leave current finances and reserve adequacy unverified."))
    if online_url:
        story.append(Paragraph(
            f'<link href="{escape(online_url, quote=True)}" color="#12655E"><u>Open the complete online review</u></link>',
            _STYLE["body"],
        ))

    visible = [
        item for item in items
        if len(item.title) <= 260 and len(item.body) <= (560 if limit >= 5 else 390)
        and len(item.authority) <= 350 and 0 < len(item.citations) <= 5
        and all(len(cite) <= 300 for cite in item.citations)
    ]
    featured = [item for item in visible if item.rank >= 8][:min(3, limit)]
    if featured:
        story.append(_p("Key issues for the buyer", "heading"))
        story.extend(KeepTogether(_card(item, limit < 5)) for item in featured)
    elif not visible and not any(figures.values()):
        story.append(_p("The available records support limited conclusions. Start with the records listed below."))
    used = {(item.section, item.topic) for item in featured}
    for section, label in _TOPICS.items():
        section_items = []
        for item in visible:
            if item.section == section and (section, item.topic) not in used:
                section_items.append(item)
                used.add((section, item.topic))
                if len(section_items) >= limit:
                    break
        rows = [row for row in figures.get(section, []) if len(row[2]) <= 300][:limit]
        if section_items or rows:
            heading = _p(label, "heading")
            if rows:
                story.extend((heading, _table(rows), Spacer(1, 9)))
            elif section_items:
                story.append(KeepTogether([heading, *_card(section_items.pop(0), limit < 5)]))
            story.extend(KeepTogether(_card(item, limit < 5)) for item in section_items)
    closing = [_p("What to verify before buying", "heading")]
    actions = _actions(report, min(limit, 3))
    for label, names in actions:
        closing.extend((_p(label, "card"), _p(names)))
    if not actions:
        closing.append(_p("Check the dates and scope of the supplied records and request current copies where needed."))
    closing.append(_p(
        "This review covers the uploaded documents. Current finances, coverage and enforcement "
        "require records for the relevant period. Citation checks assess quoted text and page location. "
        "Confirm material numbers, dates and conclusions against the relevant records.",
        "meta",
    ))
    story.append(KeepTogether(closing))
    if evidence_cards:
        story.append(_p("Detailed analysis and source evidence", "heading"))
        story.extend(KeepTogether(card) for card in evidence_cards)
    buffer = BytesIO()
    doc = SimpleDocTemplate(buffer, pagesize=letter, leftMargin=48, rightMargin=48,
                            topMargin=49, bottomMargin=55, title=title, author="HOAIntel",
                            invariant=1)
    doc.build(story, onFirstPage=_footer, onLaterPages=_footer)
    return buffer.getvalue()


def render_buyer_pdf(result: dict, *, online_url: str = "", generated: str = "") -> bytes:
    """Render, inspect the real page count, and regenerate with smaller selections if needed."""
    items = _items(result)
    figures = _figures(result)
    for limit in (6, 4, 3, 2, 1):
        args = (result, items, figures, online_url, limit, generated)
        try:
            data = _layout(*args)
        except LayoutError:
            continue
        pages = len(PdfReader(BytesIO(data)).pages)
        if 1 <= pages <= MAX_PAGES:
            if pages == MAX_PAGES:
                return data
            # Find the longest evidence appendix that fits the real rendered page count.
            cards = _evidence_cards(result)
            low, high = 1, len(cards)
            while low <= high:
                count = (low + high) // 2
                try:
                    expanded = _layout(*args, cards[:count])
                    fits = len(PdfReader(BytesIO(expanded)).pages) <= MAX_PAGES
                except LayoutError:
                    fits = False
                if fits:
                    data = expanded
                    low = count + 1
                else:
                    high = count - 1
            return data
    raise PdfExportError("The buyer PDF could not be formatted within ten pages.")
