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

  // Cloudflare holds the DNS zone, so its token is always required.
  const cloudflareToken = process.env.CLOUDFLARE_API_TOKEN;
  if (!cloudflareToken) problems.push('CLOUDFLARE_API_TOKEN is not set (see .env.example)');

  // At least one hosting provider token must be present. Only providers with a
  // token are active during a run.
  const hosting = {
    netlify: process.env.NETLIFY_AUTH_TOKEN || '',
    vercel: process.env.VERCEL_TOKEN || '',
    render: process.env.RENDER_API_KEY || '',
  };
  if (!hosting.netlify && !hosting.vercel && !hosting.render) {
    problems.push('No hosting provider token set. Set at least one of NETLIFY_AUTH_TOKEN, VERCEL_TOKEN, or RENDER_API_KEY (see .env.example)');
  }

  if (problems.length) {
    throw new Error(`Configuration problems:\n  - ${problems.join('\n  - ')}`);
  }

  const timeouts = fileConfig.timeouts || {};

  const netlifyAttachMode = (fileConfig.netlifyAttachMode || 'primary').trim().toLowerCase();
  if (!['alias', 'primary'].includes(netlifyAttachMode)) {
    throw new Error(`config.json "netlifyAttachMode" must be "alias" or "primary", got "${netlifyAttachMode}"`);
  }

  return {
    rootDomain: fileConfig.rootDomain.trim().toLowerCase(),
    netlifySuffix: (fileConfig.netlifySuffix || 'netlify.app').trim().toLowerCase(),
    netlifyAttachMode,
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
    verifyConcurrency: Math.max(1, fileConfig.verifyConcurrency ?? 10),
    dnsResolvers: fileConfig.dnsResolvers || ['1.1.1.1', '8.8.8.8'],
    vercelTeamId: process.env.VERCEL_TEAM_ID?.trim() || '',
    tokens: {
      cloudflare: cloudflareToken,
      netlify: hosting.netlify,
      vercel: hosting.vercel,
      render: hosting.render,
    },
  };
}
