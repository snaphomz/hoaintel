export function pdf(pages: { text?: string; drawOnly?: boolean }[]): Buffer {
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, index) => `${4 + index * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const contents = pages.map((page) => {
    if (page.drawOnly) {
      // No text operators at all: this page has no text layer, like a scan.
      return "0.2 g 40 40 100 100 re f";
    }
    // Several short lines, not one long one: pdftotext clips a single line that runs off the page.
    const words = (page.text ?? "").split(" ");
    const lines: string[] = [];
    for (let index = 0; index < words.length; index += 7) lines.push(words.slice(index, index + 7).join(" "));
    return `BT /F1 12 Tf 50 720 Td ${lines.map((line) => `(${line}) Tj 0 -16 Td`).join(" ")} ET`;
  });
  for (const [index, stream] of contents.entries()) {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + index * 2} 0 R >>`,
    );
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  let text = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const position = text.length;
    text += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return position;
  });
  const xref = text.length;
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  text += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  return Buffer.from(`${text}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

export const dense =
  "Special assessment: $18,000 per unit, payable in three installments. " +
  "The board may levy the assessment without a vote of the membership under section 5.2 of the " +
  "declaration, subject to the notice requirements described in the bylaws. The association shall " +
  "give at least thirty days written notice before the first installment becomes due and payable.";
export const reserve =
  "Reserve fund balance is $240,000 against a fully funded target of $1,100,000. The most recent " +
  "reserve study recommends an annual contribution that the current budget does not fund in full, " +
  "which the board acknowledged in the minutes of the annual meeting and in the budget narrative " +
  "circulated to all owners of record before the fiscal year began. " +
  "These restrictions bind every owner in the association and are enforced by the board of directors.";
