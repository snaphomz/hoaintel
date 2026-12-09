"""The shape of an analysis report.

Deliberately absent: any score, grade, rating, or index field. The report describes what the
documents say and what they do not. See rules/v1.1.0.md rule A.

Optionality is avoided on purpose. Every field is required and uses "" or [] for "nothing here",
because a JSON Schema that admits null is the least portable part of the format.
"""

import copy
import re
from typing import Literal

from pydantic import BaseModel, ConfigDict

_FENCE = re.compile(r"^\s*```(?:json)?\s*(.*?)\s*```\s*$", re.DOTALL)


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Evidence(_Strict):
    """A verbatim quote that supports a finding, addressed by file and PDF page."""

    filename: str
    page: int  # 1-based, as the PDF is delivered
    quote: str  # verbatim, <= 300 chars


class Finding(_Strict):
    rule_id: str
    rule_title: str
    # The buyer question the finding answers (REPORT_STRUCTURE.md § 3). Kept as a plain
    # string with a default so reports written before this field existed still parse.
    category: str = ""
    status: Literal["pass", "fail", "insufficient_information", "not_applicable"]
    severity: Literal["high", "medium", "low", "none"]
    why_it_matters: str
    means: str = ""  # plain language for someone who has never read a declaration
    does_not_establish: str = ""  # mandatory, including on a pass
    evidence: list[Evidence]
    calculation: str  # inputs, operation, result; "" where the check is not numeric
    next_action: str
    classification: Literal[
        "", "compliant", "non_compliant", "potential_legal_conflict", "document_conflict",
        "insufficient_evidence", "superseded_provision", "not_applicable", "informational",
        "homeowner_restriction",
    ] = ""
    requirement_type: Literal["", "law", "lender", "governing_document", "due_diligence"] = ""
    applicability: str = ""
    authority: str = ""
    legal_effective_date: str = ""
    temporal_context: str = ""
    missing_information: str = ""


class MissingEvidence(_Strict):
    item: str
    why_it_matters: str
    rule_or_statute: str
    requested_from: Literal["association", "seller", "agent", "lender", "unknown"]


class Conflict(_Strict):
    description: str
    evidence: list[Evidence]
    resolution: str = ""
    homeowner_impact: str = ""
    missing_information: str = ""


class LegalConflict(_Strict):
    """A provision and a statute that appear to meet, with the question left for counsel.

    Deliberately not a verdict: the fields name a provision, the law, and what a document
    review cannot settle. No field may assert that a provision is void or unenforceable.
    """

    provision: str
    law: str
    question: str
    finding: str = ""


class NotApplicable(_Strict):
    check: str
    reason: str


class DocumentReviewed(_Strict):
    filename: str
    document_type: str
    association_name: str
    period: str
    notes: str
    dates: str = ""


class NameVariant(_Strict):
    """One association name as written in one file, with where it was found."""

    name: str
    filename: str
    page: int


class Packet(_Strict):
    """Whether the upload is one association's documents, and the names it goes by."""

    assessment: str
    names_found: list[NameVariant]


class KeyFigure(_Strict):
    """An amount a buyer will ask about, labelled by what kind of amount it is."""

    label: str
    value: str
    basis: Literal["budgeted", "actual", "projected", "disclosed", "other"]
    filename: str
    page: int
    note: str = ""
    quote: str = ""


class BuyerRule(_Strict):
    """An occupancy or use restriction a buyer needs before closing."""

    topic: str
    rule_text: str
    filename: str
    page: int
    permission: Literal[
        "", "prohibited", "permitted", "conditional", "approval_required",
        "subject_to_law", "not_specified",
    ] = ""
    evidence: list[Evidence] = []


class AnalysisReport(_Strict):
    association: str
    packet: Packet
    documents_reviewed: list[DocumentReviewed]
    key_figures: list[KeyFigure]
    buyer_rules: list[BuyerRule]
    findings: list[Finding]
    missing_evidence: list[MissingEvidence]
    conflicts: list[Conflict]
    checks_not_applicable: list[NotApplicable]
    # Defaulted so a report written before this index existed still parses; the skeleton
    # asks for the key on every request, so a fresh report always carries it.
    legal_conflicts: list[LegalConflict] = []
    limitations: list[str]


SEVERITY_ORDER = {"high": 0, "medium": 1, "low": 2, "none": 3}


def _inline(node, defs):
    """Replace {"$ref": "#/$defs/X"} with X, and drop keys the API does not need.

    Pydantic emits nested models as $refs into "$defs". The structured-output format is
    more portable without them, so the schema is flattened before it is sent.
    """
    if isinstance(node, dict):
        if "$ref" in node:
            return _inline(defs[node["$ref"].split("/")[-1]], defs)
        return {
            key: _inline(value, defs)
            for key, value in node.items()
            if key not in ("title", "$defs", "definitions")
        }
    if isinstance(node, list):
        return [_inline(item, defs) for item in node]
    return node


def output_schema(compact: bool = False) -> dict:
    """The JSON Schema sent as output_config.format.

    `compact=True` returns the form the API's structured outputs accept: every object
    closed with `additionalProperties: false`, every property required (so the grammar has
    a single alternative per object rather than one per subset of optional keys), and no
    descriptions. The Anthropic API compiles the schema to a grammar and refuses one that
    is too large — observed as `400 The compiled grammar is too large` for this report —
    and these three reductions are what brings it inside the limit without touching the
    document types, which stay strict and validate the reply in code.

    Keys that are optional in the model are required here with an empty string or empty
    list, which is what the instruction already asks the model to send.
    """
    raw = AnalysisReport.model_json_schema()
    defs = raw.pop("$defs", {})
    schema = _inline(raw, defs)
    if compact:
        return _close(_tighten(schema, AnalysisReport))
    return schema


def _tighten(node, model):
    """Make every property of an object required, and drop prose the API does not need.

    Walks the schema beside the model that produced it, because an inline schema carries no
    type names of its own; a list's item model comes from the annotation behind it.
    """
    if not isinstance(node, dict):
        return node

    out = {key: value for key, value in node.items() if key != "description"}

    if node.get("type") == "object" and "properties" in node:
        fields = {
            name: _tighten_field(field, model.model_fields[name])
            for name, field in node["properties"].items()
            if name in getattr(model, "model_fields", {})
        }
        out["properties"] = fields
        out["required"] = list(fields)
        out["additionalProperties"] = False

    elif node.get("type") == "array" and "items" in node:
        out["items"] = _tighten_items(node["items"], model)

    return out


def _tighten_field(field, annotation):
    """One property, with the model for a nested object or array taken from its annotation."""
    inner = _annotation_model(annotation)
    if isinstance(inner, type) and hasattr(inner, "model_fields"):
        return _tighten(field, inner)
    if isinstance(inner, list) and inner and hasattr(inner[0], "model_fields"):
        result = {key: value for key, value in field.items() if key != "description"}
        if field.get("type") == "array" and "items" in field:
            result["items"] = _tighten(field["items"], inner[0])
        return result
    return {key: value for key, value in field.items() if key != "description"}


def _tighten_items(items, model):
    inner = _annotation_model(model)
    if isinstance(inner, list) and inner and hasattr(inner[0], "model_fields"):
        return _tighten(items, inner[0])
    return {key: value for key, value in items.items() if key != "description"}


def _annotation_model(annotation):
    """The model a field's annotation names, unwrapping list[X] for the caller."""
    from typing import get_args, get_origin

    origin = get_origin(annotation)
    if origin is list:
        args = get_args(annotation)
        return [args[0]] if args else None
    return annotation


def _close(node):
    """Every object in the tree carries additionalProperties: false, as the API requires."""
    if isinstance(node, dict):
        out = {key: _close(value) for key, value in node.items()}
        if out.get("type") == "object" and "properties" in out:
            out["additionalProperties"] = False
        return out
    if isinstance(node, list):
        return [_close(item) for item in node]
    return node


def extract_json(text: str) -> str:
    """Recover the JSON object from a response that may wrap or pad it.

    A provider that enforces output_config.format returns bare JSON. A proxy that treats the
    schema as a hint may return it inside a markdown fence, or with a sentence either side.
    Both shapes are handled; anything else is left to validation to reject.
    """
    stripped = text.strip()
    fenced = _FENCE.match(stripped)
    if fenced:
        return fenced.group(1).strip()

    start = stripped.find("{")
    end = stripped.rfind("}")
    if start != -1 and end > start:
        return stripped[start : end + 1]
    return stripped


def parse_report(text: str) -> AnalysisReport:
    """Validate the model's JSON against the report model.

    The provider used here does not enforce output_config.format, so the returned object is
    repaired before validation: known alternative key names are mapped to the canonical ones,
    keys the model invented are dropped, missing scalars are filled, and enum values are
    coerced. The models themselves stay strict, so nothing beyond this repair passes.
    """
    import json

    raw = json.loads(extract_json(text))
    return AnalysisReport.model_validate(_normalise(raw, AnalysisReport))


# --- repair of a non-enforced response -------------------------------------------------------

# Alternative spellings, normalised to lowercase letters and digits. Each alias lists the
# canonical fields it may stand for, in priority order; the first one the target model
# actually has wins. Context therefore decides, e.g. "association" means association_name
# inside documents_reviewed and association at the top level.
_ALIASES: dict[str, tuple[str, ...]] = {
    "filename": ("filename",),
    "file": ("filename",),
    "document": ("filename", "document_type", "item"),
    "doc": ("filename",),
    "name": ("filename", "rule_title", "check", "item"),
    "type": ("document_type",),
    "doctype": ("document_type",),
    "documenttype": ("document_type",),
    "category": ("document_type",),
    "association": ("association_name", "association"),
    "associationname": ("association_name",),
    "hoa": ("association_name",),
    "hoaname": ("association_name",),
    "period": ("period",),
    "fiscalyear": ("period",),
    "year": ("period",),
    "timeframe": ("period",),
    "notes": ("notes",),
    "note": ("notes",),
    "comment": ("notes",),
    "comments": ("notes",),
    "summary": ("notes",),
    "observations": ("notes",),
    "ruleid": ("rule_id",),
    "id": ("rule_id",),
    "ref": ("rule_id",),
    "reference": ("rule_id", "rule_or_statute"),
    "rule": ("rule_id", "rule_title"),
    "ruletitle": ("rule_title",),
    "title": ("rule_title",),
    "check": ("check", "rule_title"),
    "status": ("status",),
    "result": ("status",),
    "outcome": ("status",),
    "severity": ("severity",),
    "priority": ("severity",),
    "risk": ("severity",),
    "whyitmatters": ("why_it_matters",),
    "why": ("why_it_matters", "reason"),
    "explanation": ("why_it_matters", "reason"),
    "rationale": ("why_it_matters",),
    "significance": ("why_it_matters",),
    "impact": ("why_it_matters",),
    "evidence": ("evidence",),
    "citations": ("evidence",),
    "citation": ("evidence",),
    "supportingevidence": ("evidence",),
    "nextaction": ("next_action",),
    "action": ("next_action",),
    "recommendation": ("next_action",),
    "nextstep": ("next_action",),
    "nextsteps": ("next_action",),
    "remedy": ("next_action",),
    "item": ("item",),
    "missingeitem": ("item",),
    "missing": ("item",),
    "ruleorstatute": ("rule_or_statute",),
    "statute": ("rule_or_statute",),
    "legalauthority": ("rule_or_statute",),
    "legalauthorities": ("rule_or_statute",),
    "authority": ("rule_or_statute",),
    "requestedfrom": ("requested_from",),
    "from": ("requested_from",),
    "requestfrom": ("requested_from",),
    "source": ("requested_from",),
    "description": ("description",),
    "conflict": ("description",),
    "issue": ("description",),
    "detail": ("description",),
    "reason": ("reason",),
    "quotee": ("quote",),
    "quote": ("quote",),
    "text": ("quote",),
    "excerpt": ("quote",),
    "page": ("page",),
    "pagenumber": ("page",),
    "pagenum": ("page",),
    "pg": ("page",),
}

_FILL: dict[str, object] = {
    "association": "",
    "filename": "",
    "document_type": "",
    "association_name": "",
    "period": "",
    "notes": "",
    "rule_id": "",
    "rule_title": "",
    "status": "insufficient_information",
    "severity": "none",
    "why_it_matters": "",
    "calculation": "",
    "next_action": "",
    "item": "",
    "rule_or_statute": "",
    "requested_from": "unknown",
    "description": "",
    "check": "",
    "reason": "",
    "quote": "",
    "page": 0,
    "label": "",
    "value": "",
    "basis": "other",
    "topic": "",
    "rule_text": "",
    "name": "",
    "packet": {"assessment": "", "names_found": []},
    "documents_reviewed": [],
    "key_figures": [],
    "buyer_rules": [],
    "findings": [],
    "missing_evidence": [],
    "conflicts": [],
    "checks_not_applicable": [],
    "limitations": [],
    "evidence": [],
    "names_found": [],
}

_STATUS = {
    "pass": "pass", "passed": "pass", "ok": "pass", "compliant": "pass", "met": "pass",
    "fail": "fail", "failed": "fail", "breach": "fail", "noncompliant": "fail",
    "exceeded": "fail", "deficient": "fail",
    "notapplicable": "not_applicable", "na": "not_applicable", "skip": "not_applicable",
    "insufficientinformation": "insufficient_information",
    "insufficient": "insufficient_information", "unknown": "insufficient_information",
    "unclear": "insufficient_information", "notenoughinfo": "insufficient_information",
}

_SEVERITY = {
    "high": "high", "critical": "high", "severe": "high", "urgent": "high", "major": "high",
    "medium": "medium", "moderate": "medium", "med": "medium", "important": "medium",
    "low": "low", "minor": "low", "info": "low", "informational": "low",
    "none": "none", "nil": "none",
}

_REQUESTED_FROM = {
    "association": "association", "hoa": "association", "board": "association",
    "seller": "seller", "sellers": "seller", "ownership": "seller",
    "agent": "agent", "agents": "agent", "realtor": "agent", "broker": "agent",
    "lender": "lender", "lenders": "lender", "bank": "lender",
}

_BASIS = {
    "budgeted": "budgeted", "budget": "budgeted", "historical": "budgeted",
    "historicalbudget": "budgeted", "proforma": "budgeted",
    "actual": "actual", "actuals": "actual", "incurred": "actual",
    "projected": "projected", "projection": "projected", "estimated": "projected",
    "forecast": "projected",
    "disclosed": "disclosed", "disclosure": "disclosed", "stated": "disclosed",
}

_PAGE = re.compile(r"-?\d+")


def _key(name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", name.lower())


def _as_text(value) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "; ".join(_as_text(item) for item in value if _as_text(item))
    return str(value)


def _as_page(value) -> int:
    if isinstance(value, bool):
        return 0
    if isinstance(value, int):
        return value
    found = _PAGE.search(str(value or ""))
    return int(found.group()) if found else 0


def _normalise(value, model):
    """Recursively shape `value` to `model`: rename, drop, fill, coerce."""
    element = _element(model)
    if element is not model:  # a list[...] field; a bare item is accepted
        if isinstance(value, list):
            return [_normalise(item, element) for item in value]
        if value is None or value == "":
            return []
        return [_normalise(value, element)]

    if isinstance(model, type) and issubclass(model, BaseModel):
        fields = model.model_fields
        # Field names carry underscores; comparison happens without them, as for aliases.
        by_key = {_key(name): name for name in fields}
        out: dict = {}
        if isinstance(value, dict):
            for raw_key, raw_value in value.items():
                key = _key(str(raw_key))
                target = by_key.get(key)
                if target is None:
                    target = next(
                        (by_key[_key(c)] for c in _ALIASES.get(key, ()) if _key(c) in by_key),
                        None,
                    )
                if target is None:
                    continue
                out[target] = _normalise(raw_value, fields[target].annotation)
        for name, default in _FILL.items():
            if name in fields and name not in out:
                out[name] = copy.deepcopy(default)
        return out

    if model is int:
        return _as_page(value)
    if model is str:
        return _as_text(value)
    if _is_literal(model):
        return _normalise_literal(model, value)
    return value


def _element(model):
    """The item type of list[X], or a passthrough for anything else."""
    args = getattr(model, "__args__", ())
    if args and len(args) == 1 and not _is_literal(model):
        return args[0]
    return model


def _is_literal(model) -> bool:
    return getattr(model, "__origin__", None) is Literal


def _normalise_literal(model, value):
    allowed = list(getattr(model, "__args__", ()))
    text = _as_text(value)
    key = _key(text)
    if "pass" in allowed:  # a status field
        return _STATUS.get(key, "insufficient_information")
    if "high" in allowed:  # a severity field
        return _SEVERITY.get(key, "none")
    if "association" in allowed:  # a requested_from field
        return _REQUESTED_FROM.get(key, "unknown")
    if "budgeted" in allowed:  # a kind-of-amount field
        return _BASIS.get(key, "other")
    if "approval_required" in allowed:
        key = {"permittedwithconditions": "conditional", "requiresapproval": "approvalrequired",
               "subjecttolegallimitations": "subjecttolaw"}.get(key, key)
    if "" in allowed:
        return next((item for item in allowed if _key(item) == key), "")
    return allowed[0] if allowed else text


def sort_findings(report: AnalysisReport) -> AnalysisReport:
    """Merge repeat findings with identical conclusions and order by severity."""
    unique: dict[str, Finding] = {}
    for finding in report.findings:
        identity = str(finding.model_dump(exclude={"evidence"}))
        if identity in unique:
            previous = unique[identity]
            sources = {
                (item.filename, item.page, item.quote): item
                for item in [*previous.evidence, *finding.evidence]
            }
            unique[identity] = previous.model_copy(update={"evidence": list(sources.values())})
        else:
            unique[identity] = finding
    ordered = sorted(unique.values(), key=lambda f: SEVERITY_ORDER.get(f.severity, 99))
    return report.model_copy(update={"findings": ordered})
