export const PROD_API_BASE_URL = 'https://retune-backend.herokuapp.com/api/krillion';
export const LOCAL_API_BASE_URL = 'http://localhost:9000/api/krillion';
export const POLL_INTERVAL_MS = 500;
export const GRACE_MS = 1500;
export const VALID_TIERS = ['plankton', 'tooclever', 'schooler', 'rare', 'deepcut', 'krillion'];

function isLocalHost() {
  const host = window.location.hostname;
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

export function getApiBaseUrl() {
  // Explicit override still wins (useful for staging or a non-default local port).
  const params = new URLSearchParams(window.location.search);
  const override = params.get('api');
  if (override) {
    return override.replace(/\/+$/, '');
  }
  // Served from your own machine -> local backend. Otherwise -> Heroku.
  return isLocalHost() ? LOCAL_API_BASE_URL : PROD_API_BASE_URL;
}

export function isMockMode() {
  const params = new URLSearchParams(window.location.search);
  return params.get('mock') === '1';
}

export function getRoomParam() {
  const params = new URLSearchParams(window.location.search);
  return params.get('room') || '';
}
