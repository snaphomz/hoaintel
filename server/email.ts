// Local email. With SMTP configured it sends; without it, it writes a real message
// file and says so. It never claims a delivery that did not happen.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const RFC2822 = (): string => new Date().toUTCString();

const base64Lines = (buffer: Buffer): string =>
  buffer.toString("base64").replace(/(.{76})/g, "$1\r\n").replace(/\r\n$/, "");

export interface MessageInput {
  to: string;
  subject: string;
  body: string;
  pdf: Buffer;
  filename: string;
}

export function buildMessage({ to, subject, body, pdf, filename }: MessageInput): string {
  const boundary = `hoaintel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const lines = [
    "From: HOAIntel demo <hoaintel-demo@localhost>",
    `To: ${to}`,
    `Subject: ${subject}`,
    `Date: ${RFC2822()}`,
    `Message-ID: <${Date.now()}.${Math.random().toString(36).slice(2)}@localhost>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    "This is a multi-part message in MIME format.",
    "",
    `--${boundary}`,
    'Content-Type: text/plain; charset="utf-8"',
    "Content-Transfer-Encoding: 8bit",
    "",
    body,
    "",
    `--${boundary}`,
    `Content-Type: application/pdf; name="${filename}"`,
    "Content-Transfer-Encoding: base64",
    `Content-Disposition: attachment; filename="${filename}"`,
    "",
    base64Lines(pdf),
    "",
    `--${boundary}--`,
    "",
  ];
  return lines.join("\r\n");
}

export function validAddress(value: unknown): value is string {
  return typeof value === "string" && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value.trim());
}

export async function saveEmail({ directory, message }: { directory: string; message: string }): Promise<string> {
  const path = join(directory, "email.eml");
  await writeFile(path, message, "utf8");
  return path;
}

interface Nodemailer {
  createTransport(url: string): { sendMail(message: unknown): Promise<unknown> };
}

export interface DeliveryOutcome {
  delivered: boolean;
  path?: string;
  reason?: string;
}

/**
 * `delivered` is only true when a mail transport accepted the message.
 */
export async function deliver({
  directory,
  to,
  subject,
  body,
  pdfPath,
  filename,
}: {
  directory: string;
  to: string;
  subject: string;
  body: string;
  pdfPath: string;
  filename: string;
}): Promise<DeliveryOutcome> {
  const pdf = await readFile(pdfPath);
  const message = buildMessage({ to, subject, body, pdf, filename });
  const saved = await saveEmail({ directory, message });
  const smtp = process.env.SMTP_URL;
  if (!smtp) {
    return {
      delivered: false,
      path: saved,
      reason: "No SMTP is configured on this machine, so nothing was sent. The message was saved as a file.",
    };
  }
  let nodemailer: Nodemailer;
  try {
    // A variable specifier keeps this optional dependency out of type resolution.
    const specifier = "nodemailer";
    nodemailer = (await import(specifier)) as Nodemailer;
  } catch {
    return {
      delivered: false,
      path: saved,
      reason: "SMTP_URL is set but nodemailer is not installed, so nothing was sent. The message was saved as a file.",
    };
  }
  const transport = nodemailer.createTransport(smtp);
  await transport.sendMail({
    from: "hoaintel-demo@localhost",
    to,
    subject,
    text: body,
    attachments: [{ filename, path: pdfPath }],
  });
  return { delivered: true, path: saved };
}
