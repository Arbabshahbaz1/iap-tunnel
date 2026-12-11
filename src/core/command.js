'use strict';
const { TYPES } = require('./config');

/**
 * Build the gcloud argument vector for a tunnel (no shell is ever involved).
 * ssh-forward : gcloud compute ssh <bastion> -- -N -L local:remoteHost:remotePort
 * iap-direct  : gcloud compute start-iap-tunnel <instance> <port> --local-host-port=localhost:local
 */
function buildArgs(t, localPort) {
  if (t.mode === 'iap-direct') {
    return [
      'compute', 'start-iap-tunnel', t.instance, String(t.remotePort),
      `--local-host-port=localhost:${localPort}`,
      `--project=${t.project}`, `--zone=${t.zone}`,
    ];
  }
  return [
    'compute', 'ssh', `--project=${t.project}`, `--zone=${t.zone}`, '--tunnel-through-iap', t.instance,
    '--', '-N', '-L', `${localPort}:${t.remoteHost}:${t.remotePort}`,
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'TCPKeepAlive=yes',
  ];
}

/** Copy-friendly strings for a running tunnel. */
function connectionStrings(t, localPort) {
  const hostPort = `localhost:${localPort}`;
  const scheme = (TYPES[t.type] || TYPES.other).scheme;
  return { hostPort, url: scheme ? `${scheme}://${hostPort}` : hostPort };
}

module.exports = { buildArgs, connectionStrings };
