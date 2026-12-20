#!/usr/bin/env node
// Update project live URLs in Sanity from a custom-subdomains JSON report.
//
// For every project in the report that is live with an active certificate
// (`live === true` and `ssl === "active"`), this finds Sanity documents whose
// URL field currently holds the project's OLD url and rewrites it to the NEW
// subdomain url. Projects already on the new url are detected and left alone, so
// it is safe to run repeatedly.
//
// Usage:
//   node src/index.js                 # use the default input file (see config.json)
//   node src/index.js path/to.json    # use a specific report file
//   node src/index.js --dry-run       # show what would change, change nothing
//   node src/index.js --help
//
// See SETUP.md for the full walkthrough.

import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';

import { loadConfig, projectRoot } from './config.js';
import { SanityClient } from './sanity.js';
import { logger, color } from './logger.js';

function parseArgs(argv) {
  const opts = { dryRun: false, help: false, inputFile: null };
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    else opts.inputFile = arg;
  }
  return opts;
}

function printHelp() {
  console.log(`
sanity-project-urls

  node src/index.js                 Use the default input file (config.json defaultInputFile)
  node src/index.js path/to.json    Use a specific custom-subdomains report
  node src/index.js --dry-run       Show what would change, change nothing
  node src/index.js --help

Config (projectId, dataset, docType, urlField) lives in config.json.
The write token lives in .env. See SETUP.md.
`);
}

// Normalize a URL for comparison: drop protocol, leading www., trailing slashes,
// and case, so "https://Foo.com/" and "foo.com" match.
function normUrl(u) {
  return String(u || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
}

function readReport(inputFile) {
  let raw;
  try {
    raw = readFileSync(inputFile, 'utf8');
  } catch (err) {
    throw new Error(`Could not read input file "${inputFile}": ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Input file "${inputFile}" is not valid JSON: ${err.message}`);
  }
  const sites = Array.isArray(parsed) ? parsed : parsed.sites;
  if (!Array.isArray(sites)) {
    throw new Error(`Input file "${inputFile}" has no "sites" array (expected a custom-subdomains report).`);
  }
  return sites;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const config = loadConfig();
  const sanity = new SanityClient({ ...config.sanity, token: config.token });

  // Resolve the input file (argument wins; otherwise the configured default,
  // resolved relative to this folder).
  const inputFile = opts.inputFile
    ? (isAbsolute(opts.inputFile) ? opts.inputFile : join(process.cwd(), opts.inputFile))
    : (isAbsolute(config.defaultInputFile) ? config.defaultInputFile : join(projectRoot, config.defaultInputFile));

  logger.info(`${color.bold('sanity-project-urls')}  ${color.dim(`project: ${config.sanity.projectId} | dataset: ${config.sanity.dataset} | field: ${config.urlField}`)}`);
  logger.info(color.dim(`input: ${inputFile}`));
  if (opts.dryRun) logger.info(color.yellow('DRY RUN: no changes will be made.'));

  const sites = readReport(inputFile);

  // Split the report into eligible projects (live + ssl active, with both urls)
  // and the rest (reported as skipped so you can see why).
  const records = [];
  const eligibleByOld = new Map(); // normalized oldUrl -> { name, oldUrl, newUrl }
  const eligibleByNew = new Map(); // normalized newUrl -> same, to detect already-done

  for (const s of sites) {
    const base = { name: s.name, oldUrl: s.oldUrl, newUrl: s.newUrl };
    if (!s.oldUrl || !s.newUrl) {
      records.push({ ...base, status: 'skipped', reason: 'report entry has no oldUrl/newUrl', docIds: [] });
      continue;
    }
    if (s.live !== true) {
      records.push({ ...base, status: 'skipped', reason: `not live (live=${s.live})`, docIds: [] });
      continue;
    }
    if (s.ssl !== 'active') {
      records.push({ ...base, status: 'skipped', reason: `ssl not active (ssl=${s.ssl})`, docIds: [] });
      continue;
    }
    const nOld = normUrl(s.oldUrl);
    const nNew = normUrl(s.newUrl);
    if (eligibleByOld.has(nOld) && eligibleByOld.get(nOld).newUrl !== s.newUrl) {
      logger.warn(`two eligible projects share oldUrl ${s.oldUrl}; using the first (${eligibleByOld.get(nOld).name})`);
    } else {
      eligibleByOld.set(nOld, base);
      eligibleByNew.set(nNew, base);
    }
  }

  logger.info(color.dim(`${eligibleByOld.size} eligible project(s) in the report, ${records.length} skipped up front.`));

  if (eligibleByOld.size === 0) {
    finish(records, [], config, inputFile, opts);
    return;
  }

  // Fetch candidate documents from Sanity (those that have the URL field set).
  const typeFilter = config.docType ? `_type == "${config.docType}" && ` : '';
  const groq = `*[${typeFilter}defined(${config.urlField})]{_id, _type, "value": ${config.urlField}}`;
  logger.info(color.dim('querying Sanity for documents with the URL field...'));
  const docs = await sanity.query(groq);
  logger.info(color.dim(`  ${docs.length} document(s) returned`));

  // Index documents by their normalized URL value.
  const docsByNorm = new Map();
  for (const d of docs) {
    if (typeof d.value !== 'string') continue;
    const key = normUrl(d.value);
    if (!docsByNorm.has(key)) docsByNorm.set(key, []);
    docsByNorm.get(key).push(d);
  }

  // Decide the action for each eligible project, and collect patches.
  const patches = [];
  for (const [nOld, project] of eligibleByOld) {
    const nNew = normUrl(project.newUrl);
    const toUpdate = docsByNorm.get(nOld) || [];   // docs still on the old url
    const already = docsByNorm.get(nNew) || [];     // docs already on the new url

    if (toUpdate.length > 0) {
      for (const d of toUpdate) {
        patches.push({ patch: { id: d._id, set: { [config.urlField]: project.newUrl } } });
      }
      records.push({
        ...project,
        status: opts.dryRun ? 'would-update' : 'updated',
        reason: `${toUpdate.length} document(s)`,
        docIds: toUpdate.map((d) => d._id),
      });
      logger.heading(`${project.name}`);
      logger.info(`   ${color.dim(project.oldUrl)} ${color.dim('->')} ${project.newUrl}`);
      (opts.dryRun ? logger.step : logger.ok)(`${opts.dryRun ? 'would update' : 'updating'} ${toUpdate.length} document(s): ${toUpdate.map((d) => d._id).join(', ')}`);
    } else if (already.length > 0) {
      records.push({ ...project, status: 'already-current', reason: `${already.length} document(s) already on newUrl`, docIds: already.map((d) => d._id) });
    } else {
      records.push({ ...project, status: 'not-found', reason: 'no Sanity document has this oldUrl or newUrl', docIds: [] });
    }
  }

  // Apply the patches in one transaction (unless this is a dry run).
  if (!opts.dryRun && patches.length > 0) {
    logger.heading(`Applying ${patches.length} patch(es) to Sanity...`);
    await sanity.mutate(patches);
    logger.ok('done');
  }

  finish(records, patches, config, inputFile, opts);
}

function finish(records, patches, config, inputFile, opts) {
  records.sort((a, b) => String(a.name).localeCompare(String(b.name)));

  // Summary
  logger.heading('Summary');
  const counts = records.reduce((m, r) => ((m[r.status] = (m[r.status] || 0) + 1), m), {});
  const pad = (s, n) => String(s).padEnd(n);
  const nameW = Math.max(12, ...records.map((r) => String(r.name).length));
  for (const r of records) {
    const tint = r.status === 'updated' ? color.green
      : r.status === 'would-update' ? color.yellow
      : r.status === 'already-current' ? color.dim
      : r.status === 'not-found' ? color.yellow
      : color.dim;
    console.log(`  ${pad(r.name, nameW)}  ${tint(pad(r.status, 16))}  ${color.dim(r.reason || '')}`);
  }
  logger.blank();
  logger.info(Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ') || 'nothing to do');

  // Write the report.
  const outDir = join(projectRoot, 'output');
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const payload = {
    generatedAt: new Date().toISOString(),
    inputFile,
    dryRun: opts.dryRun,
    docType: config.docType || '(any)',
    urlField: config.urlField,
    patchCount: patches.length,
    counts,
    projects: records,
  };
  const file = join(outDir, `sanity-url-update-${stamp}.json`);
  writeFileSync(file, JSON.stringify(payload, null, 2));
  writeFileSync(join(outDir, 'latest.json'), JSON.stringify(payload, null, 2));
  logger.heading('Output');
  logger.info(`  ${color.cyan(file)}`);
  logger.info(`  ${color.dim('(also written to output/latest.json)')}`);
}

main().catch((err) => {
  console.error(`\n${color.red('Error:')} ${err.message}`);
  process.exit(1);
});
