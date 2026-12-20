#!/usr/bin/env node
// Entry point: attaches `<project>.<rootDomain>` subdomains to projects hosted on
// Netlify, Vercel, and/or Render, creates the matching Cloudflare DNS records,
// and verifies SSL. DNS always lives in one Cloudflare zone.
//
// Usage:
//   node src/index.js                       Process all eligible projects (every configured provider)
//   node src/index.js proj-a proj-b         Process only the named projects
//   node src/index.js --sites a,b,c         Same, comma-separated
//   node src/index.js --provider vercel     Limit to one or more providers (comma-separated)
//   node src/index.js --dry-run             Show what would happen, change nothing
//   node src/index.js --no-ssl-wait         Trigger SSL but do not wait/verify
//   node src/index.js --help
//
// See SETUP.md for the full walkthrough.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadConfig, projectRoot } from './config.js';
import { CloudflareClient } from './cloudflare.js';
import { NetlifyProvider } from './providers/netlify.js';
import { VercelProvider } from './providers/vercel.js';
import { RenderProvider } from './providers/render.js';
import { waitForDns, waitForTls, checkTls } from './verify.js';
import { logger, color } from './logger.js';

const KNOWN_PROVIDERS = ['netlify', 'vercel', 'render'];

// A project name becomes the subdomain label, so it must be DNS-safe. Netlify
// names always are; Vercel/Render names could in theory contain characters that
// would produce an invalid hostname. Allow letters, digits, hyphens, and dots
// (for nested labels), with no leading/trailing hyphen or dot in any label.
function isValidSubdomainLabel(name) {
  const n = String(name).toLowerCase();
  if (n.length === 0 || n.length > 253) return false;
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(n);
}

function parseArgs(argv) {
  const opts = { dryRun: false, sslWait: true, help: false, names: [], providers: [] };
  const pushList = (target, value) => target.push(...value.split(',').map((s) => s.trim()).filter(Boolean));
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--no-ssl-wait') opts.sslWait = false;
    else if (arg === '--all') { /* default behavior, accepted for clarity */ }
    else if (arg === '--sites') { pushList(opts.names, argv[i + 1] || ''); i += 1; }
    else if (arg.startsWith('--sites=')) pushList(opts.names, arg.slice('--sites='.length));
    else if (arg === '--provider') { pushList(opts.providers, argv[i + 1] || ''); i += 1; }
    else if (arg.startsWith('--provider=')) pushList(opts.providers, arg.slice('--provider='.length));
    else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    else opts.names.push(arg);
  }
  opts.selected = opts.names.length > 0;
  opts.providers = opts.providers.map((p) => p.toLowerCase());
  return opts;
}

function printHelp() {
  console.log(`
custom-subdomains (Netlify, Vercel, Render)

  node src/index.js                    Process all eligible projects, every configured provider
  node src/index.js proj-a proj-b      Process only the named projects
  node src/index.js --sites a,b,c      Same, comma-separated
  node src/index.js --provider vercel  Limit to one or more providers (comma-separated)
  node src/index.js --dry-run          Show what would happen, change nothing
  node src/index.js --no-ssl-wait      Trigger SSL but do not wait/verify
  node src/index.js --help

Config lives in config.json (rootDomain, timeouts). Tokens live in .env.
A provider is active only when its token is set. See SETUP.md.
`);
}

// Decides whether a project should be processed in "all" mode and why.
// Returns { eligible, reason, newUrl } where newUrl is the subdomain already in
// place for skipped-but-done projects (so the CMS can still map them), or null.
function classify(project, rootDomain) {
  const fqdn = `${project.name}.${rootDomain}`.toLowerCase();
  const custom = project.customDomains || [];

  // Already pointed at its target subdomain (done manually before, or a prior run).
  if (custom.includes(fqdn)) {
    return { eligible: false, reason: 'already has its subdomain', newUrl: `https://${fqdn}` };
  }
  // No custom domain yet: a fresh personal project. Process it.
  if (custom.length === 0) {
    return { eligible: true, reason: 'no custom domain yet', newUrl: null };
  }
  // On some other subdomain of the root domain: treat as already handled.
  const onRoot = custom.find((d) => d.endsWith(`.${rootDomain}`));
  if (onRoot) {
    return { eligible: false, reason: `already on a ${rootDomain} subdomain (${onRoot})`, newUrl: `https://${onRoot}` };
  }
  // A real external custom domain: a client site or the main site. Never touch.
  return { eligible: false, reason: `has an external custom domain (${custom[0]})`, newUrl: null };
}

// Builds a fresh output record for a project.
function newRecord(project, fqdn, overrides = {}) {
  return {
    provider: project.provider,
    id: project.id,
    name: project.name,
    oldUrl: project.oldUrl,
    newUrl: fqdn ? `https://${fqdn}` : null,
    status: 'pending',
    reason: '',
    dns: 'n/a',
    primary: 'n/a',
    ssl: 'n/a',
    ...overrides,
  };
}

// Runs a function over items with a bounded number of concurrent workers.
async function mapWithConcurrency(items, limit, fn) {
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const idx = next;
      next += 1;
      await fn(items[idx], idx);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
  await Promise.all(workers);
}

// PHASE 1: sets a project up (DNS, attach domain, trigger SSL) but does NOT wait
// for the certificate. Returns a record whose status is one of:
//   'provisioned' - setup done, certificate verification still pending (Phase 2)
//   'dry-run'     - nothing changed (dry run)
//   'failed'      - a setup step failed; the project is left in a re-runnable state
async function setupProject(project, ctx) {
  const { config, cf, zoneId, opts, providerByName } = ctx;
  const { rootDomain } = config;
  const provider = providerByName.get(project.provider);

  const label = project.name;
  const fqdn = `${label}.${rootDomain}`.toLowerCase();
  const target = project.dnsTarget.toLowerCase();
  const record = newRecord(project, fqdn);

  // Guard: the project name must be a valid subdomain label.
  if (!isValidSubdomainLabel(label)) {
    record.status = 'failed';
    record.reason = `project name "${label}" is not a valid subdomain label; rename it to use only letters, digits, and hyphens`;
    logger.heading(`${color.dim(`[${project.provider}]`)} ${label}`);
    logger.err(record.reason);
    return record;
  }

  // If the Netlify hourly primary-domain limit was already hit earlier this run,
  // defer the remaining Netlify projects immediately (no wasted DNS polling).
  if (project.provider === 'netlify' && ctx.netlifyLimitHit) {
    record.status = 'deferred';
    record.reason = 'Netlify hourly primary-domain limit reached earlier this run; re-run later to continue';
    logger.heading(`${color.dim('[netlify]')} ${label}  ${color.dim('->')}  ${fqdn}`);
    logger.warn('deferred (hourly limit)');
    return record;
  }

  logger.heading(`${color.dim(`[${project.provider}]`)} ${label}  ${color.dim('->')}  ${fqdn}`);

  // 1. Cloudflare DNS record (idempotent).
  try {
    const existing = await cf.findRecord(zoneId, 'CNAME', fqdn);
    const conflicts = (await cf.listRecordsByName(zoneId, fqdn)).filter((r) => r.type !== 'CNAME');
    if (conflicts.length) {
      record.status = 'failed';
      record.reason = `conflicting ${conflicts.map((r) => r.type).join('/')} record(s) on ${fqdn}; remove them first`;
      record.dns = 'conflict';
      logger.err(record.reason);
      return record;
    }

    if (existing) {
      const correct = existing.content.replace(/\.$/, '').toLowerCase() === target && existing.proxied === config.cloudflare.proxied;
      if (correct) {
        record.dns = 'exists';
        logger.ok(`DNS record already correct (CNAME ${label} -> ${target})`);
      } else if (opts.dryRun) {
        record.dns = 'would-update';
        logger.step(`would update DNS record to CNAME ${label} -> ${target}`);
      } else {
        await cf.updateRecord(zoneId, existing.id, { type: 'CNAME', name: fqdn, content: target, proxied: config.cloudflare.proxied, ttl: config.cloudflare.ttl });
        record.dns = 'updated';
        logger.ok(`DNS record updated (CNAME ${label} -> ${target})`);
      }
    } else if (opts.dryRun) {
      record.dns = 'would-create';
      logger.step(`would create DNS record CNAME ${label} -> ${target}`);
    } else {
      await cf.createRecord(zoneId, { type: 'CNAME', name: fqdn, content: target, proxied: config.cloudflare.proxied, ttl: config.cloudflare.ttl });
      record.dns = 'created';
      logger.ok(`DNS record created (CNAME ${label} -> ${target}, proxied ${config.cloudflare.proxied})`);
    }
  } catch (err) {
    record.status = 'failed';
    record.reason = `DNS step: ${err.message}`;
    logger.err(record.reason);
    return record;
  }

  if (opts.dryRun) {
    record.status = 'dry-run';
    record.reason = 'no changes made (dry run)';
    record.primary = 'would-attach';
    record.ssl = 'would-verify';
    logger.step(`would attach ${fqdn} on ${project.provider} and verify SSL`);
    return record;
  }

  // 2. Wait for DNS to propagate on public resolvers before attaching/provisioning.
  logger.step('waiting for DNS to propagate on public resolvers...');
  const dnsResult = await waitForDns(fqdn, target, {
    servers: config.dnsResolvers,
    timeoutSeconds: config.timeouts.dnsPollSeconds,
    intervalSeconds: config.timeouts.dnsPollIntervalSeconds,
  });
  if (!dnsResult.resolved) {
    record.status = 'failed';
    record.reason = `DNS did not propagate within ${config.timeouts.dnsPollSeconds}s; re-run later to finish`;
    logger.err(record.reason);
    return record;
  }
  logger.ok('DNS is resolving publicly');

  // 3. Attach the subdomain to the project (Netlify sets it primary; Vercel and
  //    Render add it as a serving domain, leaving the platform URL working).
  try {
    const result = await provider.attachDomain(project, fqdn);
    record.primary = result.primary;
    logger.ok(`${fqdn} attached${result.note ? ` (${result.note})` : ''}`);
  } catch (err) {
    // Netlify free plan: primary custom domain can only change ~3 times/hour.
    // Treat it as a soft defer, not a failure, and stop attaching more Netlify
    // projects this run so we do not waste time polling DNS for them.
    if (project.provider === 'netlify' && /only be changed .* per hour/i.test(err.message)) {
      ctx.netlifyLimitHit = true;
      record.status = 'deferred';
      record.reason = 'Netlify hourly primary-domain limit reached (about 3/hour on the free plan); re-run later to continue';
      logger.warn(record.reason);
      return record;
    }
    record.status = 'failed';
    record.reason = `attach domain: ${err.message}`;
    logger.err(record.reason);
    return record;
  }

  // 4. Trigger certificate provisioning where the provider needs it (Netlify).
  //    Do NOT wait here; Phase 2 verifies the certificate concurrently.
  try {
    await provider.triggerSsl(project);
    logger.step('SSL provisioning requested (verification deferred to the end)');
  } catch (err) {
    if (/certificate parameter is required/i.test(err.message)) {
      record._sslNote = 'needs-reset';
      record.reason = 'provider reports a stale certificate; reset SSL for this project, then re-run';
      logger.warn(record.reason);
    } else {
      logger.warn(`SSL provisioning request failed: ${err.message} (will still verify)`);
    }
  }

  record.status = 'provisioned';
  record.ssl = 'pending';
  return record;
}

// PHASE 2: verifies certificates concurrently. Projects attached this pass are
// polled until their cert is valid (or the timeout). Projects already attached in
// an earlier pass (skipped, with a newUrl) get a quick read-only check so their
// `ssl` field is accurate in the report, without changing their status. Updates
// records in place.
async function verifyCertificates(records, ctx) {
  const { config, opts } = ctx;
  const toPoll = records.filter((r) => r.status === 'provisioned');
  const toConfirm = records.filter((r) => r.status === 'skipped' && r.newUrl != null);
  if (toPoll.length === 0 && toConfirm.length === 0) return;

  logger.heading(
    `Phase 2: verifying SSL for ${toPoll.length} new + ${toConfirm.length} already-attached project(s), ${config.verifyConcurrency} at a time`,
  );

  const targets = [
    ...toPoll.map((record) => ({ record, mode: 'poll' })),
    ...toConfirm.map((record) => ({ record, mode: 'confirm' })),
  ];

  await mapWithConcurrency(targets, config.verifyConcurrency, async ({ record, mode }) => {
    const fqdn = record.newUrl.replace(/^https:\/\//, '');

    if (mode === 'confirm') {
      // Already attached before this run: just refresh the ssl field, read-only.
      const quick = await checkTls(fqdn);
      record.ssl = quick.ok ? 'active' : 'pending';
      if (!quick.ok) logger.warn(`${fqdn}: already attached but SSL not valid yet (${quick.reason})`);
      return;
    }

    const result = opts.sslWait
      ? await waitForTls(fqdn, { timeoutSeconds: config.timeouts.sslPollSeconds, intervalSeconds: config.timeouts.sslPollIntervalSeconds })
      : await checkTls(fqdn);

    if (result.ok) {
      record.ssl = 'active';
      record.status = 'updated';
      record.reason = 'done';
      logger.ok(`${fqdn}: SSL active`);
    } else {
      record.status = 'updated-ssl-pending';
      record.ssl = record._sslNote === 'needs-reset' ? 'needs-reset' : 'pending';
      if (!record.reason) {
        record.reason = opts.sslWait
          ? `SSL not valid within ${config.timeouts.sslPollSeconds}s: ${result.reason}; re-run to re-check`
          : `SSL not yet valid: ${result.reason}; re-run to re-check`;
      }
      logger.warn(`${fqdn}: SSL pending (${result.reason})`);
    }
    delete record._sslNote;
  });
}

function printSummary(records) {
  logger.heading('Summary');
  const pad = (s, n) => String(s).padEnd(n);
  const nameW = Math.max(12, ...records.map((r) => r.name.length));
  console.log(`  ${pad('PROJECT', nameW)}  ${pad('PROVIDER', 9)}  ${pad('STATUS', 22)}  REASON`);
  for (const r of records) {
    const tint = r.status === 'updated' ? color.green
      : r.status.startsWith('skipped') ? color.dim
      : r.status === 'failed' ? color.red
      : color.yellow;
    console.log(`  ${pad(r.name, nameW)}  ${color.dim(pad(r.provider, 9))}  ${tint(pad(r.status, 22))}  ${color.dim(r.reason || '')}`);
  }
}

function writeOutput(records, opts, activeProviders) {
  const outDir = join(projectRoot, 'output');
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = join(outDir, `subdomains-${stamp}.json`);
  const payload = {
    generatedAt: new Date().toISOString(),
    mode: opts.selected ? 'selected' : 'all',
    providers: activeProviders,
    dryRun: opts.dryRun,
    count: records.length,
    sites: records,
  };
  writeFileSync(file, JSON.stringify(payload, null, 2));
  writeFileSync(join(outDir, 'latest.json'), JSON.stringify(payload, null, 2));
  return file;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const config = loadConfig();
  const cf = new CloudflareClient(config.tokens.cloudflare);

  // Validate any requested provider names.
  for (const name of opts.providers) {
    if (!KNOWN_PROVIDERS.includes(name)) {
      throw new Error(`Unknown provider "${name}". Known providers: ${KNOWN_PROVIDERS.join(', ')}`);
    }
  }

  // Build the set of active providers: configured (token set), and matching the
  // optional --provider filter.
  const all = [new NetlifyProvider(config), new VercelProvider(config), new RenderProvider(config)];
  let active = all.filter((p) => p.isConfigured());
  if (opts.providers.length) {
    for (const name of opts.providers) {
      const p = all.find((x) => x.name === name);
      if (!p.isConfigured()) throw new Error(`Provider "${name}" was requested but its token is not set (see .env.example).`);
    }
    active = active.filter((p) => opts.providers.includes(p.name));
  }
  const activeNames = active.map((p) => p.name);

  logger.info(`${color.bold('custom-subdomains')}  ${color.dim(`root domain: ${config.rootDomain} | providers: ${activeNames.join(', ')}`)}`);
  if (opts.dryRun) logger.info(color.yellow('DRY RUN: no changes will be made.'));

  // Resolve the Cloudflare zone once. CLOUDFLARE_ZONE_ID (optional) lets a token
  // without Zone:Read still work.
  let zoneId = process.env.CLOUDFLARE_ZONE_ID?.trim();
  if (!zoneId) {
    zoneId = await cf.getZoneId(config.rootDomain);
    if (!zoneId) {
      throw new Error(`No Cloudflare zone found for "${config.rootDomain}". Is the domain on this Cloudflare account, and does the token have Zone:Read? You can also set CLOUDFLARE_ZONE_ID in .env to skip this lookup.`);
    }
  }

  // Gather projects from every active provider (also live-tests each token).
  const providerByName = new Map();
  const allProjects = [];
  for (const provider of active) {
    providerByName.set(provider.name, provider);
    logger.info(color.dim(`fetching projects from ${provider.name}...`));
    const projects = await provider.listProjects();
    logger.info(color.dim(`  ${projects.length} from ${provider.name}`));
    allProjects.push(...projects);
  }

  const records = [];
  let toProcess = [];

  if (opts.selected) {
    // Selected mode: only the named projects, across all active providers.
    const wanted = new Set(opts.names.map((n) => n.toLowerCase()));
    const matched = new Set();
    for (const project of allProjects) {
      if (!wanted.has(project.name.toLowerCase())) continue;
      matched.add(project.name.toLowerCase());
      // Safety: never overwrite an external custom domain even if named explicitly.
      const verdict = classify(project, config.rootDomain);
      if (!verdict.eligible && verdict.reason.startsWith('has an external')) {
        records.push(newRecord(project, null, { status: 'skipped', reason: `${verdict.reason}; refusing to change it` }));
        continue;
      }
      toProcess.push(project);
    }
    for (const name of opts.names) {
      if (!matched.has(name.toLowerCase())) {
        records.push({
          provider: 'n/a', id: null, name, oldUrl: null, newUrl: null,
          status: 'failed', reason: 'no project with this name on the active provider(s)',
          dns: 'n/a', primary: 'n/a', ssl: 'n/a',
        });
      }
    }
  } else {
    // All mode: classify every project; keep the skip records for visibility.
    for (const project of allProjects) {
      const verdict = classify(project, config.rootDomain);
      if (verdict.eligible) {
        toProcess.push(project);
      } else {
        records.push(newRecord(project, null, { status: 'skipped', reason: verdict.reason, newUrl: verdict.newUrl }));
      }
    }
  }

  // Detect name collisions: two projects (on different providers) wanting the
  // same subdomain. Keep the first, flag the rest instead of fighting over DNS.
  // Seed with names already attached in a previous pass (skipped, with a newUrl)
  // so an eligible project on another provider cannot hijack a live subdomain's
  // DNS record.
  const claimed = new Map();
  for (const r of records) {
    if (r.status === 'skipped' && r.newUrl != null) {
      claimed.set(r.name.toLowerCase(), { provider: r.provider, attached: true });
    }
  }
  const deduped = [];
  for (const project of toProcess) {
    const key = project.name.toLowerCase();
    if (claimed.has(key)) {
      const first = claimed.get(key);
      const fqdn = `${project.name}.${config.rootDomain}`;
      const how = first.attached ? 'is already attached to' : 'collides with';
      records.push(newRecord(project, null, {
        status: 'failed',
        reason: `${fqdn} ${how} the ${first.provider} project of the same name; rename one or run them separately`,
      }));
      continue;
    }
    claimed.set(key, project);
    deduped.push(project);
  }
  toProcess = deduped;

  logger.info(color.dim(`${toProcess.length} project(s) to process, ${records.length} skipped or flagged up front.`));

  const ctx = { config, cf, zoneId, opts, providerByName, netlifyLimitHit: false };

  // PHASE 1: set every project up. Sequential so provider/Cloudflare mutations
  // stay polite; no cert waiting happens here.
  if (toProcess.length) logger.heading(`Phase 1: setting up ${toProcess.length} project(s)`);
  for (const project of toProcess) {
    try {
      records.push(await setupProject(project, ctx));
    } catch (err) {
      records.push(newRecord(project, `${project.name}.${config.rootDomain}`, { status: 'failed', reason: err.message }));
      logger.err(`${project.name}: ${err.message}`);
    }
  }

  // PHASE 2: verify all provisioned certificates at once (skipped on dry run).
  if (!opts.dryRun) {
    await verifyCertificates(records, ctx);
  }

  for (const r of records) delete r._sslNote;

  // Mark which records represent a live, canonical subdomain so a downstream
  // consumer (e.g. a CMS) can filter on one boolean without having to reason
  // about status across multiple passes. True when the subdomain is attached,
  // whether this pass did it (`updated`/`updated-ssl-pending`) or a prior pass
  // did and it is now detected as already done (`skipped` with a newUrl).
  // False for deferred, failed, external-domain skips (newUrl is null), and dry runs.
  for (const r of records) {
    r.live = r.newUrl != null
      && r.status !== 'dry-run'
      && ['updated', 'updated-ssl-pending', 'skipped'].includes(r.status);
  }

  records.sort((a, b) => a.name.localeCompare(b.name));

  printSummary(records);
  const file = writeOutput(records, opts, activeNames);
  logger.heading('Output');
  logger.info(`  ${color.cyan(file)}`);
  logger.info(`  ${color.dim('(also written to output/latest.json)')}`);

  // If Netlify's hourly limit deferred some projects, say so and signal the
  // wrapper (exit 10) that another pass is needed later.
  const deferred = records.filter((r) => r.status === 'deferred').length;
  if (deferred > 0) {
    logger.blank();
    logger.info(color.yellow(`${deferred} Netlify project(s) deferred by the hourly primary-domain limit. Re-run in about an hour to continue (run-until-done.sh does this automatically).`));
    process.exitCode = 10;
  }
}

// Transient, retryable failures (no connectivity, DNS hiccup, reset) should not
// permanently stop the long-running wrapper; exit 20 so it waits and retries.
// Everything else (bad config, bad token, etc.) exits 1 so the wrapper stops.
function isTransientError(err) {
  const parts = [err?.message, err?.cause?.code, err?.cause?.message].filter(Boolean).join(' ');
  return /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN|socket hang up|network/i.test(parts);
}

main().catch((err) => {
  console.error(`\n${color.red('Error:')} ${err.message}`);
  if (isTransientError(err)) {
    console.error(color.yellow('This looks like a temporary network problem (e.g. no connectivity yet after waking). Exit 20: the wrapper will wait and retry.'));
    process.exit(20);
  }
  process.exit(1);
});
