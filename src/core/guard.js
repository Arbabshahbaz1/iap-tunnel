'use strict';

/**
 * Decide whether a tunnel may be opened. Production tunnels need a reason when the
 * "requireReason" setting is on. Enforced in the main process, not just the UI.
 * Returns { ok: true, reason } or { ok: false, error }.
 */
function checkStart(tunnel, settings, reason) {
  const r = String(reason || '').trim().slice(0, 200);
  if (tunnel.protected && settings.requireReason && r.length < 3) {
    return { ok: false, error: 'A reason is required to open a production tunnel.' };
  }
  return { ok: true, reason: tunnel.protected ? r : '' };
}

module.exports = { checkStart };
