const base = (import.meta.env.VITE_API_BASE_URL ?? "").replace(/\/$/, "");
export const isHostedDemo = Boolean(base);

export function rememberJobAccess(jobId: string, access: string): void {
  sessionStorage.setItem(`hoaintel.job.${jobId}`, access);
}

export function apiFetch(path: string | URL | Request, init?: RequestInit): Promise<Response> {
  if (typeof path !== "string" || !path.startsWith("/api/")) return fetch(path, init);
  const headers = new Headers(init?.headers);
  const jobId = /^\/api\/jobs\/([a-f0-9-]{36})(?:\/|$)/.exec(path)?.[1];
  if (isHostedDemo && jobId) {
    const access = sessionStorage.getItem(`hoaintel.job.${jobId}`);
    if (access) headers.set("x-job-access", access);
  }
  return fetch(base + path, { ...init, headers });
}

export async function artifactUrl(path: string, signal?: AbortSignal): Promise<string> {
  if (!isHostedDemo) return path;
  const response = await apiFetch(path, { signal });
  if (!response.ok) throw new Error("This file is unavailable.");
  return (await response.json() as { url: string }).url;
}
