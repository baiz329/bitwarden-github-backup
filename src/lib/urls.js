'use strict';

/**
 * URL safety helpers (v1.0.3, F5).
 *
 * The old checks used a prefix regex `^http://(localhost|127\.0\.0\.1)`,
 * which also accepted `http://localhost.evil.example/` and
 * `http://127.0.0.1.nip.io/` — both resolve to attacker hosts, and the
 * GitHub token would then travel over plaintext HTTP. Every check here
 * parses with `new URL()` and compares the hostname exactly.
 */

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

/** Plain HTTP is only acceptable when it stays on this machine. */
function isLoopbackHttpUrl(value) {
  try {
    const u = new URL(String(value || ''));
    return u.protocol === 'http:' && isLoopbackHost(u.hostname);
  } catch {
    return false;
  }
}

function isHttpsUrl(value) {
  try {
    return new URL(String(value || '')).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Remote endpoints that carry secrets (git remotes, notification servers):
 * https, or plain http only on loopback. Anything else — including
 * `http://localhost.evil.example/` — is rejected.
 */
function isSafeRemoteUrl(value) {
  return isHttpsUrl(value) || isLoopbackHttpUrl(value);
}

/** Plain-HTTP(S) URL whose hostname is exactly this machine, any scheme. */
function isLoopbackUrl(value) {
  try {
    const u = new URL(String(value || ''));
    return isLoopbackHost(u.hostname);
  } catch {
    return false;
  }
}

module.exports = { isLoopbackHost, isLoopbackUrl, isLoopbackHttpUrl, isHttpsUrl, isSafeRemoteUrl };
