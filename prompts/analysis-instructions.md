Analysis date (UTC): __ANALYSIS_DATE__.
Documents provided, in this order. Every page number you cite is 1-based within
the individual file as delivered, not the page number printed on the page.

__DOCUMENT_LIST__

Some documents are provided as extracted text rather than page images. Each
page of such a document begins with a comment of the form
<!-- page:N route:X -->. N is the 1-based page number to cite, not any number
printed on the page. route:native is the page's own text layer; route:ocr and
route:docling are machine extraction from an image or a table. A
<!-- FLAGS: ... --> line marks where recognition was uncertain, so quote that
page with care.

Analyse these documents under the rules you were given and return the single JSON
object described in section 8, using the final complete-review rules. Cite only
the filenames listed above.

Every quote must be copied character for character from the one page you cite: no
paraphrase, no ellipsis, no merged lines, no added figures. If you cannot copy a
passage exactly, cite a shorter one you can. The backend verifies quotations
against extracted page text and flags those it cannot confirm.

Three things the report is judged on. A pass is evidence, not the absence of a
problem: every pass carries an evidence quote and, where the check is numeric, its
arithmetic in `calculation`. A difference in association name between documents is a
naming variation, recorded in `packet.names_found`, not a conflict. A check about a
current external state — an evacuation order, litigation, insurance in force — is
`insufficient_information` when the documents cannot establish it, never
`not_applicable`.

Each finding carries `category`, the buyer question it answers: one of money,
reserves, condition, insurance, use, governance, exposure. `means` explains the
provision in plain language for someone who has never read a declaration;
`does_not_establish` is one sentence on what the finding cannot tell the buyer,
and is required even on a pass.

`legal_conflicts` is for a provision and a statute that appear to meet, with the
question a document review cannot settle. Record the provision, the law by citation,
and that question; never state that a provision is void, illegal, unenforceable or
compliant. An empty array means nothing of that kind was found, not that the
documents comply.

When a legal_conflicts entry names a finding, that finding carries the analysis: its
`means` and `why_it_matters` say why the provision and the law appear to meet and
what that means in practice, and its evidence quotes the provision. Link one.

Return only a valid JSON object, without Markdown fences or surrounding prose.
Use these exact key names. Use an empty string or list when a field is unknown
or inapplicable. The v1.5.0 review rules govern classification.
Provide enough substance for a detailed ten-page buyer review when the source
supports it. Give materially different issues separate findings, including
distinct legal tensions, owner obligations, enforcement procedures, maintenance
duties, assessment and collection powers, and governance provisions. Explain the
practical consequence, relevant conditions or exceptions, and what the buyer should
verify. Record material figures with their units and conditions. Keep quotations
focused, keep page-specific citations, and avoid repeating explanations across fields.

{
  "association": "",
  "packet": {
    "assessment": "",
    "names_found": [{"name": "", "filename": "", "page": 1}]
  },
  "documents_reviewed": [
    {"filename": "", "document_type": "", "association_name": "", "period": "", "notes": "", "dates": ""}
  ],
  "key_figures": [
    {"label": "", "value": "", "basis": "budgeted|actual|projected|disclosed|other",
     "filename": "", "page": 1, "note": "", "quote": ""}
  ],
  "buyer_rules": [
    {"topic": "", "rule_text": "", "filename": "", "page": 1,
     "permission": "prohibited|permitted|conditional|approval_required|subject_to_law|not_specified",
     "evidence": [{"filename": "", "page": 1, "quote": ""}]}
  ],
  "findings": [
    {"rule_id": "", "rule_title": "",
     "category": "money|reserves|condition|insurance|use|governance|exposure",
     "status": "pass|fail|insufficient_information|not_applicable",
     "severity": "high|medium|low|none", "why_it_matters": "", "means": "",
     "does_not_establish": "",
     "evidence": [{"filename": "", "page": 1, "quote": ""}],
     "calculation": "", "next_action": "", "classification": "", "requirement_type": "",
     "applicability": "", "authority": "", "legal_effective_date": "",
     "temporal_context": "", "missing_information": ""}
  ],
  "missing_evidence": [
    {"item": "", "why_it_matters": "", "rule_or_statute": "",
     "requested_from": "association|seller|agent|lender|unknown"}
  ],
  "conflicts": [
    {"description": "", "evidence": [{"filename": "", "page": 1, "quote": ""}],
     "resolution": "", "homeowner_impact": "", "missing_information": ""}
  ],
  "legal_conflicts": [
    {"provision": "", "law": "", "question": "", "finding": ""}
  ],
  "checks_not_applicable": [
    {"check": "", "reason": ""}
  ],
  "limitations": [""]
}