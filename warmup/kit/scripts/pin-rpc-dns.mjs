import https from 'node:https';

/**
 * Local DNS workaround: systemd-resolved on this machine intermittently fails
 * to resolve atlantic.dplabs-internal.com. Pin one healthy ALB IP while keeping
 * the real hostname for TLS SNI and certificate validation.
 */
const HOST = process.env.PHAROS_RPC_HOST || 'atlantic.dplabs-internal.com';
const IP = process.env.PHAROS_RPC_IP || '8.219.97.231';

const originalRequest = https.request;

function pinnedLookup(hostname, opts, callback) {
  if (typeof opts === 'function') {
    callback = opts;
    opts = {};
  }
  if (opts && opts.all) {
    return callback(null, [{ address: IP, family: 4 }]);
  }
  return callback(null, IP, 4);
}

https.request = function patchedRequest(...args) {
  // ethers calls https.request(urlString, options)
  if (typeof args[0] === 'string' && args[0].includes(HOST)) {
    const options = args[1] && typeof args[1] === 'object' ? args[1] : {};
    options.lookup = pinnedLookup;
    args[1] = options;
  } else if (args[0] && typeof args[0] === 'object' && args[0].hostname === HOST) {
    args[0].lookup = pinnedLookup;
  }
  return originalRequest.apply(this, args);
};
