// The CSRF token is the origin-bound half of the sign-in: the session cookie is sent to every 127.0.0.1 port, but
// localStorage belongs to this exact origin (scheme, host and port). Every API call sends the token as a header.
const key = 'mba.csrf';

export function readCsrf() {
  try {
    return globalThis.localStorage?.getItem(key) || null;
  } catch {
    return null;
  }
}

export function storeCsrf(value) {
  try {
    if (value) globalThis.localStorage?.setItem(key, value);
    else globalThis.localStorage?.removeItem(key);
  } catch {}
}

/** fetch() for a GET under /api that adds the CSRF header (blob views and downloads cannot be plain links). */
export async function authFetch(url, init = {}) {
  const response = await fetch(url, { ...init, headers: { ...(init.headers ?? {}), 'X-CSRF-Token': readCsrf() ?? '' } });
  // Not this server start's session (MBA restarted): forget the stored token so it is never sent again.
  if (response.status === 401) storeCsrf(null);
  return response;
}

/** Opens (or downloads) an authenticated text file through a same-origin object URL. */
export async function openAuthed(url, { download } = {}) {
  const response = await authFetch(url);
  if (!response.ok) throw new Error(String(response.status));
  const objectUrl = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = objectUrl;
  if (download) link.download = download;
  else {
    link.target = '_blank';
    link.rel = 'noopener';
  }
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}
