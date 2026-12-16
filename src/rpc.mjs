import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns/promises';
import net from 'node:net';
import { URL } from 'node:url';

const DNS_TTL_MS = 5 * 60 * 1000;
const dnsCache = new Map();

export class RpcError extends Error {
  constructor(message, { code = null, data = null, method = null, status = null, retryable = false } = {}) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.data = data;
    this.method = method;
    this.status = status;
    this.retryable = retryable;
  }

  get isRevert() {
    return (
      /revert|execution reverted|invalid opcode|out of gas/i.test(this.message) ||
      this.code === 3 ||
      this.code === -32000 ||
      this.code === -32015
    );
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function makeLookup(addresses) {
  return (hostname, options, callback) => {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    if (options?.all) {
      callback(null, addresses.map((address) => ({ address, family: net.isIPv6(address) ? 6 : 4 })));
      return;
    }
    callback(null, addresses[0], net.isIPv6(addresses[0]) ? 6 : 4);
  };
}

async function dohQuery(endpoint, hostHeader, hostname) {
  const url = new URL(endpoint);
  const query = new URLSearchParams({ name: hostname, type: 'A' });
  const path = `${url.pathname}?${query.toString()}`;
  const body = await new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: url.hostname,
        port: 443,
        path,
        method: 'GET',
        servername: hostHeader,
        headers: { Host: hostHeader, Accept: 'application/dns-json' },
        timeout: 6000,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`DoH HTTP ${res.statusCode}`));
            return;
          }
          resolve(data);
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('DoH timeout')));
    req.on('error', reject);
    req.end();
  });
  const parsed = JSON.parse(body);
  const answers = Array.isArray(parsed.Answer) ? parsed.Answer : [];
  return answers.filter((a) => a.type === 1 && a.data).map((a) => a.data);
}

/**
 * Resolve the RPC hostname without trusting a broken system resolver.
 * Order: system DNS -> Cloudflare DoH -> Google DoH -> env override -> known Atlantic IP.
 * The fallback IP is only used for the official Atlantic host and is always reported.
 */
export async function resolveRpcHost(hostname, { rpcIp = null, debug = false } = {}) {
  if (net.isIP(hostname)) return { addresses: [hostname], source: 'literal' };
  const cached = dnsCache.get(hostname);
  if (cached && cached.expiresAt > Date.now()) return cached;

  const remember = (addresses, source) => {
    const value = {
      addresses: [...new Set(addresses.filter(Boolean))],
      source,
      expiresAt: Date.now() + DNS_TTL_MS,
    };
    if (value.addresses.length) dnsCache.set(hostname, value);
    return value;
  };

  try {
    const result = await withTimeout(dns.lookup(hostname, { all: true, family: 4 }), 4000, 'system DNS');
    const addresses = result.map((entry) => entry.address);
    if (addresses.length) return remember(addresses, 'system');
  } catch (err) {
    if (debug) console.error(`[dns] system lookup failed: ${err.message}`);
  }

  for (const [endpoint, hostHeader] of [
    ['https://1.1.1.1/dns-query', 'cloudflare-dns.com'],
    ['https://8.8.8.8/resolve', 'dns.google'],
  ]) {
    try {
      const addresses = await dohQuery(endpoint, hostHeader, hostname);
      if (addresses.length) return remember(addresses, new URL(endpoint).hostname);
    } catch (err) {
      if (debug) console.error(`[dns] DoH ${endpoint} failed: ${err.message}`);
    }
  }

  if (rpcIp) return remember([rpcIp], 'PHAROS_RPC_IP');
  if (/atlantic\.dplabs-internal\.com$/i.test(hostname)) {
    return remember(['8.219.97.231'], 'known-atlantic-fallback');
  }
  throw new Error(`Could not resolve RPC host ${hostname}. Set PHAROS_RPC_IP to a known IP.`);
}

function postJson(url, payload, { timeoutMs, lookup, userAgent }) {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;
    const body = JSON.stringify(payload);
    const req = transport.request(
      {
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        servername: isHttps ? url.hostname : undefined,
        lookup,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'User-Agent': userAgent,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > 16 * 1024 * 1024) {
            req.destroy(new Error('RPC response exceeded 16 MB'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const err = new Error(`RPC HTTP ${res.statusCode}: ${text.slice(0, 300)}`);
            err.status = res.statusCode;
            err.retryable = res.statusCode === 429 || res.statusCode >= 500;
            reject(err);
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch {
            reject(new Error(`RPC returned non-JSON: ${text.slice(0, 300)}`));
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`RPC timeout after ${timeoutMs}ms`)));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

export class RpcClient {
  constructor(config, { timeoutMs = 15000, maxRetries = 5, minIntervalMs = 60 } = {}) {
    this.url = new URL(config.network.rpcUrl);
    this.chainId = BigInt(config.network.chainId);
    this.timeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
    this.minIntervalMs = minIntervalMs;
    this.userAgent = 'runway-pharos/0.1.0';
    this.debug = Boolean(config.debug);
    this.rpcIp = config.rpcIp || null;
    this.id = 0;
    this.calls = 0;
    this.lastRequestAt = 0;
    this.chainPromise = null;
    this.chainVerified = false;
    this.lastResolution = null;
  }

  async #throttle() {
    const now = Date.now();
    const wait = Math.max(0, this.minIntervalMs - (now - this.lastRequestAt));
    this.lastRequestAt = now + wait;
    if (wait > 0) await sleep(wait);
  }

  async #request(method, params = []) {
    if (!this.lastResolution) {
      this.lastResolution = await resolveRpcHost(this.url.hostname, {
        rpcIp: this.rpcIp,
        debug: this.debug,
      });
      if (this.lastResolution.source !== 'system' && this.lastResolution.source !== 'literal') {
        console.error(
          `[rpc] resolved ${this.url.hostname} via ${this.lastResolution.source}: ${this.lastResolution.addresses.join(', ')}`
        );
      }
    }
    const lookup = makeLookup(this.lastResolution.addresses);
    const payload = {
      jsonrpc: '2.0',
      id: ++this.id,
      method,
      params: params.map((value) => (typeof value === 'bigint' ? `0x${value.toString(16)}` : value)),
    };
    const json = await postJson(this.url, payload, {
      timeoutMs: this.timeoutMs,
      lookup,
      userAgent: this.userAgent,
    });
    if (json?.error) {
      const message = String(json.error.message || 'RPC error');
      throw new RpcError(message, {
        code: json.error.code ?? null,
        data: json.error.data ?? null,
        method,
        retryable: /rate limit|timeout|try again|header not found/i.test(message),
      });
    }
    if (!('result' in (json || {}))) {
      throw new RpcError('RPC response has no result field', { method });
    }
    return json.result;
  }

  async #ensureChain() {
    if (this.chainVerified) return;
    if (!this.chainPromise) {
      this.chainPromise = (async () => {
        const actual = BigInt(await this.#request('eth_chainId', []));
        if (actual !== this.chainId) {
          throw new Error(`RPC chain ID ${actual} does not match configured ${this.chainId}.`);
        }
        this.chainVerified = true;
      })();
    }
    await this.chainPromise;
  }

  async call(method, params = []) {
    this.calls += 1;
    if (method !== 'eth_chainId') await this.#ensureChain();
    let lastError = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        await this.#throttle();
        return await this.#request(method, params);
      } catch (err) {
        lastError = err;
        const retryable =
          err instanceof RpcError
            ? err.retryable
            : err.retryable === true ||
              err.code === 'ECONNRESET' ||
              err.code === 'ETIMEDOUT' ||
              err.code === 'EAI_AGAIN' ||
              /timeout|socket hang up|ECONNRESET/i.test(String(err.message));
        if (!retryable || attempt === this.maxRetries) throw err;
        const backoff = Math.min(8000, 400 * 2 ** attempt) + Math.floor(Math.random() * 250);
        if (this.debug) console.error(`[rpc] ${method} retry ${attempt + 1} in ${backoff}ms: ${err.message}`);
        await sleep(backoff);
      }
    }
    throw lastError;
  }

  get stats() {
    return { calls: this.calls, host: this.url.hostname, resolution: this.lastResolution };
  }
}

export function rpcErrorShape(err, allowedHashes = []) {
  const allowed = new Set(allowedHashes.map((h) => h.toLowerCase()));
  const message = String(err?.error?.message || err?.shortMessage || err?.message || err);
  const redacted = message.replace(/(?:0x)?[0-9a-fA-F]{64,}/g, (match) => {
    const normalized = match.startsWith('0x') ? match.toLowerCase() : `0x${match.toLowerCase()}`;
    return allowed.has(normalized) ? match : '[REDACTED_HEX]';
  });
  return {
    code: err?.code ?? err?.error?.code ?? 'RPC_OR_EXEC_ERROR',
    message: redacted.slice(0, 800),
    data: typeof err?.data === 'string' ? err.data.slice(0, 514) : null,
  };
}
