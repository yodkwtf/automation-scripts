// Loads config.json and .env, validates them, and returns a single settings object.
// Zero dependencies: a minimal .env parser keeps the project install-free.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
export const projectRoot = join(here, '..');

function loadEnvFile(path) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return; // No .env file is fine when the vars are already in the real environment.
  }
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

export function loadConfig() {
  loadEnvFile(join(projectRoot, '.env'));

  let fileConfig;
  try {
    fileConfig = JSON.parse(readFileSync(join(projectRoot, 'config.json'), 'utf8'));
  } catch (err) {
    throw new Error(`Could not read config.json: ${err.message}`);
  }

  const problems = [];
  if (!fileConfig.rootDomain) problems.push('config.json is missing "rootDomain" (e.g. "yodkwtf.com")');

  const netlifyToken = process.env.NETLIFY_AUTH_TOKEN;
  const cloudflareToken = process.env.CLOUDFLARE_API_TOKEN;
  if (!netlifyToken) problems.push('NETLIFY_AUTH_TOKEN is not set (see .env.example)');
  if (!cloudflareToken) problems.push('CLOUDFLARE_API_TOKEN is not set (see .env.example)');

  if (problems.length) {
    throw new Error(`Configuration problems:\n  - ${problems.join('\n  - ')}`);
  }

  const timeouts = fileConfig.timeouts || {};

  return {
    rootDomain: fileConfig.rootDomain.trim().toLowerCase(),
    netlifySuffix: (fileConfig.netlifySuffix || 'netlify.app').trim().toLowerCase(),
    cloudflare: {
      proxied: fileConfig.cloudflare?.proxied ?? false,
      ttl: fileConfig.cloudflare?.ttl ?? 1,
    },
    timeouts: {
      dnsPollSeconds: timeouts.dnsPollSeconds ?? 180,
      dnsPollIntervalSeconds: timeouts.dnsPollIntervalSeconds ?? 5,
      sslPollSeconds: timeouts.sslPollSeconds ?? 240,
      sslPollIntervalSeconds: timeouts.sslPollIntervalSeconds ?? 10,
    },
    dnsResolvers: fileConfig.dnsResolvers || ['1.1.1.1', '8.8.8.8'],
    tokens: {
      netlify: netlifyToken,
      cloudflare: cloudflareToken,
    },
  };
}
