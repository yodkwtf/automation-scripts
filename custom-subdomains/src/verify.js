// DNS propagation and TLS verification helpers.
// DNS is checked against public resolvers (not the local cache) so we see what
// the host's cert challenge will actually see. TLS is checked with a real handshake.

import { Resolver } from 'node:dns/promises';
import tls from 'node:tls';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeResolver(servers) {
  const resolver = new Resolver();
  try {
    resolver.setServers(servers);
  } catch {
    // Fall back to system resolver if the provided servers are invalid.
  }
  return resolver;
}

// Polls public DNS until `fqdn` resolves to the expected CNAME target (or at
// least resolves to an address). Returns { resolved, matchedTarget }.
export async function waitForDns(fqdn, expectedTarget, { servers, timeoutSeconds, intervalSeconds }) {
  const resolver = makeResolver(servers);
  const target = expectedTarget.replace(/\.$/, '').toLowerCase();
  const deadline = Date.now() + timeoutSeconds * 1000;

  for (;;) {
    // A correct CNAME chain means the name resolves to an address at all.
    let cnameMatched = false;
    let resolvesToAddress = false;

    try {
      const cnames = await resolver.resolveCname(fqdn);
      cnameMatched = cnames.some((c) => c.replace(/\.$/, '').toLowerCase() === target);
    } catch {
      // Some resolvers flatten CNAMEs; fall through to the address check.
    }

    try {
      const addrs = await resolver.resolve4(fqdn);
      resolvesToAddress = addrs.length > 0;
    } catch {
      // Not resolving yet.
    }

    if (cnameMatched || resolvesToAddress) {
      return { resolved: true, matchedTarget: cnameMatched };
    }

    if (Date.now() >= deadline) {
      return { resolved: false, matchedTarget: false };
    }
    await sleep(intervalSeconds * 1000);
  }
}

// Opens a real TLS connection to the host and reports whether the certificate
// is valid and trusted for that hostname.
export function checkTls(fqdn, timeoutMs = 10000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolve(result);
    };

    const socket = tls.connect(
      { host: fqdn, servername: fqdn, port: 443, timeout: timeoutMs },
      () => {
        done({ ok: socket.authorized, reason: socket.authorized ? 'valid certificate' : (socket.authorizationError || 'not authorized') });
      },
    );

    socket.on('error', (err) => done({ ok: false, reason: err.message }));
    socket.on('timeout', () => done({ ok: false, reason: 'tls handshake timed out' }));
  });
}

// Polls checkTls until the certificate is valid or the deadline passes.
export async function waitForTls(fqdn, { timeoutSeconds, intervalSeconds }) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let last = { ok: false, reason: 'not checked' };
  for (;;) {
    last = await checkTls(fqdn);
    if (last.ok) return last;
    if (Date.now() >= deadline) return last;
    await sleep(intervalSeconds * 1000);
  }
}
