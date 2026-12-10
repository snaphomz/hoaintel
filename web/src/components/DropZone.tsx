import { useState, type ReactElement } from "react";

export interface DropZoneProps {
  onFiles: (files: File[]) => void;
  note: string | null;
  uploading: boolean;
}

export function DropZone({ onFiles, note, uploading }: DropZoneProps): ReactElement {
  const [dragging, setDragging] = useState(false);

  return (
    <div
      className={dragging ? "drop dragging" : "drop"}
      onDragEnter={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(event) => {
        event.preventDefault();
        setDragging(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        onFiles(Array.from(event.dataTransfer.files));
      }}
    >
      <h1>Drop the disclosure packet here</h1>
      <p>
        One to eight PDFs. Each document is read on its own and its card appears as soon as it is done, so
        you have something to read while the full review is written.
      </p>
      <label className="primary" style={{ cursor: "pointer" }}>
        Choose PDFs
        <input
          type="file"
          accept="application/pdf"
          multiple
          hidden
          disabled={uploading}
          onChange={(event) => {
            const chosen = event.target.files;
            if (chosen) onFiles(Array.from(chosen));
            event.target.value = "";
          }}
        />
      </label>
      <p className="fine">The configured AI provider receives document text and any pages sent for image review.</p>
      <p className="error-line upload-note">{note ?? ""}</p>
    </div>
  );
}
