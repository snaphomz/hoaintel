// Progressive packet review. No framework, no build step.
const RANK = { money: 0, reserves: 1, condition: 2, insurance: 3, exposure: 4, use: 5, governance: 6 };

const SECTION_LABEL = {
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

const state = {
  jobId: null,
  files: [],
  deep: { status: "idle", sections: [], citations: null, report: null, error: null, pdf: null },
  models: {},
};

const $ = (id) => document.getElementById(id);
const rail = $("rail");
const cards = $("cards");
const deepPanel = $("deep");
const counts = $("counts");
const actions = $("actions");
const download = $("download");
const note = $("email-note");
const drop = $("drop");

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else node.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ------------------------------------------------------------------ upload

async function start(files) {
  if (!files.length) return;
  const selected = Array.from(files).slice(0, 8);
  drop.hidden = true;
  cards.hidden = false;

  const created = await fetch("/api/jobs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ files: selected.map((file) => ({ name: file.name, size: file.size })) }),
  }).then((response) => response.json());

  if (!created.id) {
    $("choose").after(el("p", { class: "error-line", text: created.error ?? "That upload was refused." }));
    return;
  }

  state.jobId = created.id;
  state.files = selected.map((file, index) => ({
    index,
    name: file.name,
    size: file.size,
    status: "uploading",
    livePoints: [],
    result: null,
  }));
  const requested = new URLSearchParams(location.search).get("job");
if (requested) attach(requested);
render();
  connect(created.id);

  for (let index = 0; index < selected.length; index++) {
    const file = selected[index];
    const response = await fetch(`/api/jobs/${created.id}/file/${index}`, {
      method: "PUT",
      headers: { "content-type": "application/pdf" },
      body: file,
    });
    if (!response.ok) {
      const detail = await response.json().catch(() => ({}));
      state.files[index].status = "error";
      state.files[index].error = detail.error ?? "Upload failed";
      const requested = new URLSearchParams(location.search).get("job");
if (requested) attach(requested);
render();
    }
  }

  await fetch(`/api/jobs/${created.id}/seal`, { method: "POST" });
}

// ------------------------------------------------------------------ events

function connect(jobId) {
  const source = new EventSource(`/api/jobs/${jobId}/events`);

  source.addEventListener("job", (event) => {
    const payload = JSON.parse(event.data);
    state.models = { quick: payload.quickModel, deep: payload.deepModel };
    if (!state.files.length) {
      state.files = payload.files.map((file) => ({ ...file, livePoints: [], result: null }));
    }
    const requested = new URLSearchParams(location.search).get("job");
if (requested) attach(requested);
render();
  });

  source.addEventListener("doc", (event) => {
    const { index, status, detail } = JSON.parse(event.data);
    const file = state.files[index];
    if (!file) return;
    file.status = status;
    file.detail = detail;
    const requested = new URLSearchParams(location.search).get("job");
if (requested) attach(requested);
render();
  });

  source.addEventListener("doc:point", (event) => {
    const { index, point } = JSON.parse(event.data);
    const file = state.files[index];
    if (!file) return;
    file.livePoints.push(point);
    renderCards();
  });

  source.addEventListener("doc:ready", (event) => {
    const { index, result, coverage, timings } = JSON.parse(event.data);
    const file = state.files[index];
    if (!file) return;
    file.status = "ready";
    file.result = result;
    file.coverage = coverage ?? result.coverage;
    file.timings = timings;
    file.livePoints = [];
    const requested = new URLSearchParams(location.search).get("job");
if (requested) attach(requested);
render();
  });

  source.addEventListener("doc:error", (event) => {
    const { index, message } = JSON.parse(event.data);
    const file = state.files[index];
    if (!file) return;
    file.status = "error";
    file.error = message;
    const requested = new URLSearchParams(location.search).get("job");
if (requested) attach(requested);
render();
  });

  source.addEventListener("deep", () => {
    state.deep.status = "running";
    renderDeep();
  });

  source.addEventListener("deep:section", (event) => {
    const { section } = JSON.parse(event.data);
    if (!state.deep.sections.includes(section)) state.deep.sections.push(section);
    renderDeep();
  });

  source.addEventListener("deep:ready", (event) => {
    const payload = JSON.parse(event.data);
    state.deep = {
      status: "ready",
      sections: state.deep.sections,
      citations: payload.citations,
      report: payload.report,
      ms: payload.ms,
      error: null,
      pdf: null,
    };
    renderDeep();
    actions.hidden = false;
  });

  source.addEventListener("deep:error", (event) => {
    const { message } = JSON.parse(event.data);
    state.deep.error = message;
    if (state.deep.status !== "ready") state.deep.status = payloadStatus(message);
    renderDeep();
  });

  source.addEventListener("done", (event) => {
    const { pdf } = JSON.parse(event.data);
    state.deep.pdf = pdf;
    download.href = pdf;
    actions.hidden = false;
    renderDeep();
  });

  source.addEventListener("error", () => {
    // EventSource reconnects on its own; the server replays its snapshot.
  });
}

function payloadStatus(message) {
  return message && message.includes("could not be rendered") ? "ready" : "error";
}

// ----------------------------------------------------------------- render

function pageCount() {
  return state.files.reduce((total, file) => {
    const count = file.result?.coverage?.pages_total ?? 0;
    return total + count;
  }, 0);
}

function render() {
  renderRail();
  renderCards();
  renderDeep();
  const done = state.files.filter((file) => file.status === "ready").length;
  counts.textContent = state.files.length
    ? `${done}/${state.files.length} documents · ${pageCount()} pages`
    : "";
}

function renderRail() {
  rail.replaceChildren(
    ...state.files.map((file) => {
      const flags = file.result ? file.result.points.filter((point) => point.is_red_flag).length : 0;
      const meta =
        file.status === "ready"
          ? `${flags ? `${flags} flag${flags === 1 ? "" : "s"}` : "no flags"}`
          : file.status === "error"
            ? "failed"
            : file.status;
      return el(
        "li",
        { class: "row", "data-state": file.status },
        el("span", { class: "mark", text: mark(file.status) }),
        el("span", { class: "name", title: file.name, text: shortName(file.name) }),
        el("span", { class: "meta", text: meta }),
      );
    }),
  );
}

const mark = (status) =>
  ({ ready: "✓", error: "!", queued: "○", uploading: "↑", awaiting: "○", extracting: "…", reading: "…", vision: "…", analyzing: "…" })[status] ?? "·";

function shortName(name) {
  return name.replace(/\.pdf$/i, "").replace(/_/g, " ").slice(0, 34);
}

function renderCards() {
  if (!state.files.length) return;
  cards.replaceChildren(...state.files.map(card));
}

function card(file) {
  const result = file.result;
  const points = result ? result.points : file.livePoints;
  const node = el("section", { class: `card${result ? "" : " pending"}` });

  const coverage = file.coverage ?? result?.coverage;
  const pages = coverage
    ? `${coverage.pages_read} of ${coverage.pages_total} pages read`
    : result
      ? `${result.pages_read ?? ""}`.trim()
      : "";

  node.append(
    el(
      "header",
      {},
      el("h2", { text: result?.title || file.name }),
      el("span", { class: "sub", text: [result?.document_type, pages].filter(Boolean).join(" · ") }),
    ),
  );

  if (file.status === "error") {
    node.append(el("p", { class: "error-line", text: file.error ?? "This document could not be read." }));
    return node;
  }

  if (!result) {
    node.append(
      el("p", {
        class: "summary",
        text: file.livePoints.length
          ? `${plural(file.livePoints.length, "point")} so far, still reading.`
          : "Reading this document.",
      }),
    );
    if (!file.livePoints.length) node.append(el("div", { class: "skeleton" }), el("div", { class: "skeleton" }));
  } else {
    const flags = points.filter((point) => point.is_red_flag);
    const routine = points.length - flags.length;
    const lead = `I read ${plural(coverage?.pages_read ?? 0, "page")} of this document. `;
    const line = !points.length
      ? el("p", { class: "summary" }, lead, "This pass found nothing in it to point at.")
      : flags.length
      ? el(
          "p",
          { class: "summary" },
          lead,
          el("strong", { text: `${plural(flags.length, "thing")} ${flags.length === 1 ? "needs" : "need"} your attention` }),
          routine ? `; the other ${routine} ${routine === 1 ? "is" : "are"} routine.` : ".",
        )
      : el(
          "p",
          { class: "summary" },
          lead,
          `Nothing here was marked as a red flag${routine ? `; ${routine} routine ${routine === 1 ? "point is" : "points are"} below` : ""}.`,
        );
    node.append(line);
    if (coverage?.note) node.append(el("p", { class: "fine", text: coverage.note }));
  }

  // Flags first, but every point is shown. Nothing is hidden behind a count.
  const ordered = points
    .map((point, index) => ({ point, index }))
    .sort((a, b) => {
      const flag = Number(b.point.is_red_flag) - Number(a.point.is_red_flag);
      if (flag) return flag;
      return (RANK[a.point.category] ?? 9) - (RANK[b.point.category] ?? 9);
    });
  const flagPoints = ordered.filter((entry) => entry.point.is_red_flag);
  const routinePoints = ordered.filter((entry) => !entry.point.is_red_flag);

  for (const { point, index } of flagPoints) node.append(pointNode(point, file, index));
  if (routinePoints.length) {
    node.append(el("div", { class: "divider", text: "These are details you must know about" }));
    for (const { point, index } of routinePoints) node.append(pointNode(point, file, index));
  }

  return node;
}

let selectedPoint = null;

/** Puts the cited page on the right, with the passage marked, and marks the row. */
function selectPoint(node, file, point, pointIndex) {
  selectedPoint?.classList.remove("selected");
  selectedPoint = node;
  node.classList.add("selected");

  const body = $("viewer-body");
  const label = $("viewer-label");
  const open = $("viewer-open");

  if (!file.result) {
    label.textContent = "Page";
    open.hidden = true;
    body.replaceChildren(el("p", { class: "fine", text: "The page appears once this document finishes." }));
    return;
  }
  if (!point.page) {
    label.textContent = "No page cited";
    open.hidden = true;
    body.replaceChildren(el("p", { class: "fine", text: "This point does not cite a page." }));
    return;
  }

  const url = `/api/jobs/${state.jobId}/document/${file.index}/point/${pointIndex}/page.svg`;
  label.textContent = `Page ${point.page} · ${file.name}`;
  open.href = `/api/jobs/${state.jobId}/document/${file.index}/page/${point.page}`;
  open.hidden = false;

  // An <object> loads the SVG as a document, so its embedded page image and the
  // highlight both render. An <img> tag would not paint the SVG in this browser.
  const frame = el("object", { data: `${url}?t=${Date.now()}`, type: "image/svg+xml", class: "page-frame" },
    el("p", { class: "fine", text: "The page could not be shown here. Use Open full size." }));
  body.replaceChildren(frame);
}

function pointNode(point, file, pointIndex) {
  const details = el("details", { class: `point${point.is_red_flag ? " flag" : ""}` });
  const summary = el(
    "summary",
    {},
    el("span", { class: "title", text: point.title || "Untitled point" }),
    el(
      "span",
      { class: "chips" },
      point.is_red_flag ? el("span", { class: "chip flag", text: point.severity }) : null,
      el("span", { class: "chip", text: point.category }),
    ),
  );
  summary.addEventListener("click", () => selectPoint(details, file, point, pointIndex));
  details.append(summary);

  const body = el("div", { class: "body" });
  if (point.summary) body.append(el("p", { text: point.summary }));
  if (point.details) body.append(el("p", { text: point.details }));

  if (point.quote) {
    body.append(
      el(
        "div",
        { class: "quote" },
        el("span", { class: "where", text: point.page ? `p.${point.page}` : "page not cited" }),
        point.quote,
      ),
    );
  } else {
    body.append(el("p", { class: "fine", text: "No quotation was cited for this point." }));
  }

  if (point.figures?.length) {
    const table = el("table", { class: "figures" });
    for (const row of point.figures) {
      table.append(
        el(
          "tr",
          {},
          el("td", { text: row.label }),
          el("td", { text: `${row.value}${row.basis && row.basis !== "other" ? ` · ${row.basis}` : ""}` }),
        ),
      );
    }
    body.append(table);
  }

  if (point.next_step) {
    body.append(el("div", { class: "next" }, el("b", { text: "What to do next" }), point.next_step));
  }

  details.append(body);
  return details;
}

function renderDeep() {
  const deep = state.deep;
  const children = [];

  if (deep.status === "idle") {
    children.push(el("p", { text: "Waiting for every document to finish." }));
  } else if (deep.status === "running") {
    children.push(
      el("p", { text: "Writing the full review. The cards above are final; only this report is still being written." }),
    );
    const list = el("ol");
    for (const section of deep.sections) {
      list.append(el("li", { class: "done", text: SECTION_LABEL[section] ?? section }));
    }
    list.append(el("li", { class: "wip", text: "…" }));
    children.push(list);
  } else if (deep.status === "ready") {
    const cites = deep.citations;
    if (cites) {
      const verdict = el("div", { class: "verdict" });
      verdict.append(
        el(
          "div",
          {},
          el("b", { text: `Verified ${cites.confirmed} of ${cites.total} quoted passages` }),
          " against the source pages.",
        ),
      );
      if (cites.visionItems?.length) {
        verdict.append(
          el("p", {
            class: "fine",
            text: `${plural(cites.visionItems.length, "further quote")} came from pages read as images and cannot be checked against a text layer.`,
          }),
        );
      }
      const unverified = cites.items.filter((item) => !item.confirmed);
      if (unverified.length) {
        const list = el("ul");
        for (const item of unverified.slice(0, 6)) {
          list.append(el("li", { text: `${item.filename} p.${item.page}: "${item.quote.slice(0, 80)}…"` }));
        }
        verdict.append(list);
      }
      children.push(verdict);
    }
    if (deep.error) children.push(el("p", { class: "error-line", text: deep.error }));
    if (!deep.pdf) children.push(el("p", { class: "fine", text: "Rendering the PDF…" }));
  } else if (deep.status === "error") {
    children.push(el("p", { class: "error-line", text: deep.error ?? "The deep review failed." }));
    const retry = el("button", { text: "Try the deep review again" });
    retry.addEventListener("click", async () => {
      retry.disabled = true;
      state.deep = { ...state.deep, status: "running", error: null, sections: [] };
      renderDeep();
      await fetch(`/api/jobs/${state.jobId}/deep/retry`, { method: "POST" });
    });
    children.push(retry);
  }

  deepPanel.replaceChildren(...children);
}

/** Reattach to a job that is already running, for a reload or a shared link. */
async function attach(jobId) {
  state.jobId = jobId;
  drop.hidden = true;
  cards.hidden = false;
  connect(jobId);
}

// ------------------------------------------------------------------- wiring

$("choose").addEventListener("click", () => $("files").click());
$("files").addEventListener("change", (event) => start(event.target.files));

for (const type of ["dragenter", "dragover"]) {
  drop.addEventListener(type, (event) => {
    event.preventDefault();
    drop.classList.add("dragging");
  });
}
for (const type of ["dragleave", "drop"]) {
  drop.addEventListener(type, (event) => {
    event.preventDefault();
    drop.classList.remove("dragging");
  });
}
drop.addEventListener("drop", (event) => start(event.dataTransfer.files));

$("email").addEventListener("submit", async (event) => {
  event.preventDefault();
  note.textContent = "Preparing…";
  const response = await fetch(`/api/jobs/${state.jobId}/email`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ to: $("to").value }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    note.textContent = body.error ?? "That did not work.";
    return;
  }
  note.textContent = body.delivered
    ? `Sent to ${$("to").value}.`
    : (body.reason ?? "Saved as an email file; nothing was sent.");
});

const requested = new URLSearchParams(location.search).get("job");
if (requested) attach(requested);
render();
