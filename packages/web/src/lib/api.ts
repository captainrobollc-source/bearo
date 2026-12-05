import type { DocumentRecord } from '@dot/shared';

let token: string | null = null;
let tokenPromise: Promise<string> | null = null;

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export async function getToken(force = false): Promise<string> {
  if (token && !force) return token;
  if (tokenPromise && !force) return tokenPromise;
  tokenPromise = (async () => {
    const res = await fetch('/api/session', { credentials: 'same-origin' });
    if (!res.ok) throw new ApiError(`Session request failed (${res.status})`, res.status);
    const body = (await res.json()) as { token: string };
    token = body.token;
    return token;
  })();
  try {
    return await tokenPromise;
  } finally {
    tokenPromise = null;
  }
}

export function currentToken(): string | null {
  return token;
}

interface ApiInit {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** JSON body */
  body?: unknown;
  /** Raw body (file / audio upload) */
  raw?: Blob;
  contentType?: string;
  signal?: AbortSignal;
}

async function errorMessage(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { error?: string; message?: string };
    return data.error ?? data.message ?? `${res.status} ${res.statusText}`;
  } catch {
    return `${res.status} ${res.statusText}`;
  }
}

export async function api<T>(path: string, init: ApiInit = {}, retried = false): Promise<T> {
  const t = await getToken();
  const headers: Record<string, string> = { 'x-dot-token': t };
  let body: BodyInit | undefined;
  if (init.raw) {
    body = init.raw;
    headers['content-type'] = init.contentType ?? init.raw.type ?? 'application/octet-stream';
  } else if (init.body !== undefined) {
    body = JSON.stringify(init.body);
    headers['content-type'] = 'application/json';
  }
  const res = await fetch(path, {
    method: init.method ?? (body ? 'POST' : 'GET'),
    headers,
    body,
    signal: init.signal,
    credentials: 'same-origin',
  });
  if (res.status === 401 && !retried) {
    await getToken(true);
    return api<T>(path, init, true);
  }
  if (!res.ok) throw new ApiError(await errorMessage(res), res.status);
  if (res.status === 204) return undefined as T;
  const ct = res.headers.get('content-type') ?? '';
  if (!ct.includes('application/json')) return undefined as T;
  return (await res.json()) as T;
}

export const post = <T>(path: string, body: unknown = {}) => api<T>(path, { method: 'POST', body });
export const patch = <T>(path: string, body: unknown) => api<T>(path, { method: 'PATCH', body });
export const del = <T>(path: string) => api<T>(path, { method: 'DELETE' });

export async function fetchBlob(path: string): Promise<Blob> {
  const t = await getToken();
  const res = await fetch(path, { headers: { 'x-dot-token': t } });
  if (!res.ok) throw new ApiError(await errorMessage(res), res.status);
  return res.blob();
}

/** Upload a raw file with progress (fetch has no upload progress, so XHR). */
export async function uploadDocument(
  file: File,
  opts: { profileId: string | null; source: 'upload' | 'chat' },
  onProgress?: (fraction: number) => void,
): Promise<DocumentRecord> {
  const t = await getToken();
  const params = new URLSearchParams({ name: file.name, source: opts.source });
  if (opts.profileId) params.set('profileId', opts.profileId);
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/documents?${params.toString()}`);
    xhr.setRequestHeader('x-dot-token', t);
    xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const data = JSON.parse(xhr.responseText) as { document: DocumentRecord };
          resolve(data.document);
        } catch {
          reject(new ApiError('Bad upload response', xhr.status));
        }
      } else {
        let msg = `Upload failed (${xhr.status})`;
        try {
          const data = JSON.parse(xhr.responseText) as { error?: string };
          if (data.error) msg = data.error;
        } catch {
          /* ignore */
        }
        reject(new ApiError(msg, xhr.status));
      }
    };
    xhr.onerror = () => reject(new ApiError('Network error during upload', 0));
    xhr.send(file);
  });
}
