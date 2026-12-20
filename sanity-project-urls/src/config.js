// Loads config.json and .env, validates them, returns one settings object.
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
    return; // No .env file is fine when the var is already in the real environment.
  }
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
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

  const s = fileConfig.sanity || {};
  const problems = [];
  if (!s.projectId || s.projectId === 'your-sanity-project-id') problems.push('config.json sanity.projectId is not set');
  if (!s.dataset) problems.push('config.json sanity.dataset is not set (e.g. "production")');
  if (!fileConfig.urlField) problems.push('config.json urlField is not set (the document field that holds the project URL)');

  const token = process.env.SANITY_API_TOKEN;
  if (!token) problems.push('SANITY_API_TOKEN is not set (see .env.example)');

  if (problems.length) {
    throw new Error(`Configuration problems:\n  - ${problems.join('\n  - ')}`);
  }

  return {
    sanity: {
      projectId: s.projectId.trim(),
      dataset: s.dataset.trim(),
      // Sanity versions its API by date; the URL path is /v<date>/. Strip a
      // leading "v" if the user already included it.
      apiVersion: String(s.apiVersion || '2024-10-01').trim().replace(/^v/, ''),
    },
    docType: (fileConfig.docType || '').trim(), // optional; empty = any document type
    urlField: fileConfig.urlField.trim(),
    defaultInputFile: fileConfig.defaultInputFile || '../custom-subdomains/output/latest.json',
    token,
  };
}
