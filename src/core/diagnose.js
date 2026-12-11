'use strict';

const RULES = [
  { re: /reauthentication|gcloud auth login|do not currently have an active account|not logged in/i, fatal: true,
    hint: 'Not logged in to gcloud. Click Login and try again.' },
  { re: /PERMISSION_DENIED|Required '?compute\.|iap\.tunnelInstances\.accessViaIAP|\b403\b/i, fatal: true,
    hint: 'Permission denied. You need the "IAP-secured Tunnel User" role (and access to the VM).' },
  { re: /was not found|resource .* not found|\b404\b/i, fatal: true,
    hint: 'Project, zone or instance not found. Check the tunnel settings.' },
  { re: /Network is unreachable|Errno 51|Errno 101/i, fatal: false,
    hint: 'Network unreachable. If you use a VPN, enable "Force IPv4" in Settings.' },
  { re: /4003|failed to connect to backend/i, fatal: false,
    hint: 'IAP could not reach the VM port. Check the firewall allows 35.235.240.0/20.' },
  { re: /Address already in use|bind \[127\.0\.0\.1\]/i, fatal: true,
    hint: 'Local port is already in use. Pick another local port (or use auto).' },
  { re: /Could not resolve hostname|Name or service not known/i, fatal: true,
    hint: 'The remote host could not be resolved from the bastion.' },
];

/** Classify gcloud output. Returns { fatal, message }. */
function diagnose(log) {
  const text = String(log || '');
  for (const r of RULES) if (r.re.test(text)) return { fatal: r.fatal, message: r.hint };
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => /^ERROR|error:/i.test(l));
  const last = (lines.length ? lines : text.trim().split('\n').filter(Boolean)).slice(-1)[0] || '';
  return { fatal: false, message: last.slice(0, 220) };
}

module.exports = { diagnose };
