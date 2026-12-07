const STORAGE_KEY = 'slipstream_api_secret';
const THEME_KEY = 'slipstream_theme_mode';

export function getSecret() {
  return localStorage.getItem(STORAGE_KEY) || '';
}

export function setSecret(val) {
  localStorage.setItem(STORAGE_KEY, val);
}

export function clearSecret() {
  localStorage.removeItem(STORAGE_KEY);
}

export function getThemeMode() {
  return localStorage.getItem(THEME_KEY) || 'light';
}

export function setThemeMode(mode) {
  localStorage.setItem(THEME_KEY, mode);
}

export async function apiRequest(path, { method = 'GET', body, onUnauthorized } = {}) {
  const headers = {
    Authorization: `Bearer ${getSecret()}`,
  };
  const opts = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const resp = await fetch(path, opts);
  const data = await resp.json().catch(() => ({}));
  if (resp.status === 401) {
    if (onUnauthorized) onUnauthorized();
    throw new Error(data.error || '鉴权失败');
  }
  return { ok: resp.ok, status: resp.status, data };
}

export function formatBytes(bytes) {
  if (bytes === undefined || bytes === null || Number.isNaN(Number(bytes))) return '-';
  const num = Number(bytes);
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 * 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(2)} MB`;
  return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDuration(ms) {
  if (ms === undefined || ms === null) return '-';
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}
