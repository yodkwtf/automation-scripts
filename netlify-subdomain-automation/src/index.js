#!/usr/bin/env node
// Entry point: attaches `<site>.<rootDomain>` subdomains to Netlify sites and
// creates the matching Cloudflare DNS records, then verifies SSL.
//
// Usage:
//   node src/index.js                      Process all eligible personal projects
//   node src/index.js site-a site-b        Process only the named sites
//   node src/index.js --sites a,b,c        Same, comma-separated
//   node src/index.js --dry-run            Show what would happen, change nothing
//   node src/index.js --no-ssl-wait        Trigger SSL but do not wait/verify
//   node src/index.js --help
//
// See SETUP.md for the full walkthrough.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadConfig, projectRoot } from './config.js';
import { NetlifyClient } from './netlify.js';
import { CloudflareClient } from './cloudflare.js';
import { waitForDns, waitForTls, checkTls } from './verify.js';
import { logger, color } from './logger.js';

function parseArgs(argv) {
  const opts = { dryRun: false, sslWait: true, help: false, names: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--no-ssl-wait') opts.sslWait = false;
    else if (arg === '--all') { /* default behavior, accepted for clarity */ }
    else if (arg === '--sites') {
      const list = argv[i + 1] || '';
      opts.names.push(...list.split(',').map((s) => s.trim()).filter(Boolean));
      i += 1;
    } else if (arg.startsWith('--sites=')) {
      opts.names.push(...arg.slice('--sites='.length).split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      opts.names.push(arg);
    }
  }
  opts.selected = opts.names.length > 0;
  return opts;
}

function printHelp() {
  console.log(`
netlify-subdomain-automation

  node src/index.js                  Process all eligible personal projects
  node src/index.js site-a site-b    Process only the named sites
  node src/index.js --sites a,b,c    Same, comma-separated
  node src/index.js --dry-run        Show what would happen, change nothing
  node src/index.js --no-ssl-wait    Trigger SSL but do not wait/verify
  node src/index.js --help

Config lives in config.json (rootDomain, timeouts). Tokens live in .env.
See SETUP.md for the full walkthrough.
`);
}

// Decides whether a site should be processed in "all" mode and why.
// Returns { eligible, reason, newUrl } where newUrl is the subdomain already in
// place for skipped-but-done sites (so the CMS can still map them), or null.
function classify(site, rootDomain) {
  const fqdn = `${site.name}.${rootDomain}`;
  const custom = (site.custom_domain || '').toLowerCase();
  const aliases = (site.domain_aliases || []).map((a) => a.toLowerCase());

  // Already pointed at its target subdomain (done manually before, or a prior run).
  if (custom === fqdn || aliases.includes(fqdn)) {
    return { eligible: false, reason: 'already has its subdomain', newUrl: `https://${fqdn}` };
  }
  // No custom domain yet: a fresh personal project. Process it.
  if (!custom) {
    return { eligible: true, reason: 'no custom domain yet', newUrl: null };
  }
  // On some other subdomain of the root domain: treat as already handled.
  if (custom.endsWith(`.${rootDomain}`)) {
    return { eligible: false, reason: `already on a ${rootDomain} subdomain (${custom})`, newUrl: `https://${custom}` };
  }
  // A real external custom domain: a client site or the main site. Never touch.
  return { eligible: false, reason: `has an external custom domain (${custom})`, newUrl: null };
}

// Processes one site end to end. Mutates nothing when dryRun is true.
async function processSite(site, ctx) {
  const { config, cf, netlify, zoneId, opts } = ctx;
  const { rootDomain, netlifySuffix } = config;

  const label = site.name;
  const fqdn = `${label}.${rootDomain}`;
  const target = (site.default_domain || `${label}.${netlifySuffix}`).toLowerCase();

  const record = {
    name: label,
    siteId: site.id,
    oldUrl: `https://${target}`,
    newUrl: `https://${fqdn}`,
    status: 'pending',
    reason: '',
    dns: 'n/a',
    primary: 'n/a',
    ssl: 'n/a',
  };

  logger.heading(`${label}  ${color.dim('->')}  ${fqdn}`);

  // 1. Cloudflare DNS record (idempotent).
  try {
    const existing = await cf.findRecord(zoneId, 'CNAME', fqdn);
    const conflicts = (await cf.listRecordsByName(zoneId, fqdn)).filter(
      (r) => r.type !== 'CNAME',
    );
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
        logger.ok(`DNS record already correct (CNAME ${label} -> ${target}, proxied ${config.cloudflare.proxied})`);
      } else if (opts.dryRun) {
        record.dns = 'would-update';
        logger.step(`would update DNS record to CNAME ${label} -> ${target}, proxied ${config.cloudflare.proxied}`);
      } else {
        await cf.updateRecord(zoneId, existing.id, {
          type: 'CNAME', name: fqdn, content: target, proxied: config.cloudflare.proxied, ttl: config.cloudflare.ttl,
        });
        record.dns = 'updated';
        logger.ok(`DNS record updated (CNAME ${label} -> ${target}, proxied ${config.cloudflare.proxied})`);
      }
    } else if (opts.dryRun) {
      record.dns = 'would-create';
      logger.step(`would create DNS record CNAME ${label} -> ${target}, proxied ${config.cloudflare.proxied}`);
    } else {
      await cf.createRecord(zoneId, {
        type: 'CNAME', name: fqdn, content: target, proxied: config.cloudflare.proxied, ttl: config.cloudflare.ttl,
      });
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
    record.primary = 'would-set';
    record.ssl = 'would-verify';
    logger.step(`would set primary domain to ${fqdn} and verify SSL`);
    return record;
  }

  // 2. Wait for DNS to propagate on public resolvers before touching SSL.
  logger.step('waiting for DNS to propagate on public resolvers...');
  const dnsResult = await waitForDns(fqdn, target, {
    servers: config.dnsResolvers,
    timeoutSeconds: config.timeouts.dnsPollSeconds,
    intervalSeconds: config.timeouts.dnsPollIntervalSeconds,
  });
  if (!dnsResult.resolved) {
    record.status = 'failed';
    record.reason = `DNS did not propagate within ${config.timeouts.dnsPollSeconds}s; re-run later to finish SSL`;
    logger.err(record.reason);
    return record;
  }
  logger.ok('DNS is resolving publicly');

  // 3. Set the subdomain as the primary domain, keeping existing aliases.
  try {
    const aliases = new Set(site.domain_aliases || []);
    aliases.delete(fqdn);
    await netlify.setPrimaryDomain(site.id, fqdn, Array.from(aliases));
    record.primary = 'set';
    logger.ok(`primary domain set to ${fqdn} (the ${netlifySuffix} URL now redirects to it)`);
  } catch (err) {
    record.status = 'failed';
    record.reason = `set primary domain: ${err.message}`;
    logger.err(record.reason);
    return record;
  }

  // 4. Provision the certificate.
  try {
    await netlify.provisionSSL(site.id);
    logger.step('SSL provisioning requested');
  } catch (err) {
    // A stale cert record makes Netlify ask for a certificate parameter. Flag it clearly.
    if (/certificate parameter is required/i.test(err.message)) {
      record.ssl = 'needs-reset';
      record.reason = 'Netlify reports a stale certificate; reset SSL for this site in Domain management, then re-run';
      logger.warn(record.reason);
    } else {
      logger.warn(`SSL provisioning request failed: ${err.message} (will still verify)`);
    }
  }

  // 5. Verify SSL with a real TLS handshake (unless the user opted out).
  if (!opts.sslWait) {
    const quick = await checkTls(fqdn);
    record.ssl = quick.ok ? 'active' : 'pending';
    record.status = quick.ok ? 'updated' : 'updated-ssl-pending';
    record.reason = quick.ok ? 'done' : `SSL not yet valid: ${quick.reason}`;
    (quick.ok ? logger.ok : logger.warn)(`SSL ${quick.ok ? 'active' : 'pending'} (${quick.reason})`);
    return record;
  }

  logger.step('verifying SSL certificate...');
  const tlsResult = await waitForTls(fqdn, {
    timeoutSeconds: config.timeouts.sslPollSeconds,
    intervalSeconds: config.timeouts.sslPollIntervalSeconds,
  });
  if (tlsResult.ok) {
    record.ssl = 'active';
    record.status = 'updated';
    record.reason = 'done';
    logger.ok(`SSL verified: https://${fqdn} serves a valid certificate`);
  } else {
    record.ssl = record.ssl === 'needs-reset' ? 'needs-reset' : 'pending';
    record.status = 'updated-ssl-pending';
    if (!record.reason) record.reason = `SSL not valid within ${config.timeouts.sslPollSeconds}s: ${tlsResult.reason}; re-run to re-check`;
    logger.warn(record.reason);
  }
  return record;
}

function printSummary(records) {
  logger.heading('Summary');
  const pad = (s, n) => String(s).padEnd(n);
  const nameW = Math.max(12, ...records.map((r) => r.name.length));
  console.log(`  ${pad('SITE', nameW)}  ${pad('STATUS', 22)}  REASON`);
  for (const r of records) {
    const tint = r.status === 'updated' ? color.green
      : r.status.startsWith('skipped') ? color.dim
      : r.status === 'failed' ? color.red
      : color.yellow;
    console.log(`  ${pad(r.name, nameW)}  ${tint(pad(r.status, 22))}  ${color.dim(r.reason || '')}`);
  }
}

function writeOutput(records, opts) {
  const outDir = join(projectRoot, 'output');
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = join(outDir, `subdomains-${stamp}.json`);
  const payload = {
    generatedAt: new Date().toISOString(),
    mode: opts.selected ? 'selected' : 'all',
    dryRun: opts.dryRun,
    count: records.length,
    sites: records,
  };
  writeFileSync(file, JSON.stringify(payload, null, 2));
  // Also keep a stable pointer to the most recent run for the CMS automation.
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
  const netlify = new NetlifyClient(config.tokens.netlify);
  const cf = new CloudflareClient(config.tokens.cloudflare);

  logger.info(`${color.bold('netlify-subdomain-automation')}  ${color.dim(`root domain: ${config.rootDomain}`)}`);
  if (opts.dryRun) logger.info(color.yellow('DRY RUN: no changes will be made.'));

  // Resolve the Cloudflare zone for the root domain once.
  // CLOUDFLARE_ZONE_ID (optional) lets a token without Zone:Read still work.
  let zoneId = process.env.CLOUDFLARE_ZONE_ID?.trim();
  if (!zoneId) {
    zoneId = await cf.getZoneId(config.rootDomain);
    if (!zoneId) {
      throw new Error(`No Cloudflare zone found for "${config.rootDomain}". Is the domain on this Cloudflare account, and does the token have Zone:Read? You can also set CLOUDFLARE_ZONE_ID in .env to skip this lookup.`);
    }
  }

  logger.info(color.dim('fetching sites from Netlify...'));
  const allSites = await netlify.listSites();

  // Build the working set and the record list.
  const records = [];
  let toProcess = [];

  if (opts.selected) {
    // Selected mode: only the named sites. Report names that do not exist.
    const byName = new Map(allSites.map((s) => [s.name.toLowerCase(), s]));
    for (const name of opts.names) {
      const site = byName.get(name.toLowerCase());
      if (!site) {
        records.push({
          name, siteId: null, oldUrl: null, newUrl: null,
          status: 'failed', reason: 'no Netlify site with this name', dns: 'n/a', primary: 'n/a', ssl: 'n/a',
        });
        continue;
      }
      // Safety: never overwrite an external custom domain even if named explicitly.
      const external = site.custom_domain && !site.custom_domain.toLowerCase().endsWith(`.${config.rootDomain}`) && site.custom_domain.toLowerCase() !== config.rootDomain;
      if (external) {
        records.push({
          name: site.name, siteId: site.id,
          oldUrl: `https://${site.default_domain}`, newUrl: null,
          status: 'skipped', reason: `has an external custom domain (${site.custom_domain}); refusing to change it`,
          dns: 'n/a', primary: 'n/a', ssl: 'n/a',
        });
        continue;
      }
      toProcess.push(site);
    }
  } else {
    // All mode: classify every site; keep the skip records for visibility.
    for (const site of allSites) {
      const verdict = classify(site, config.rootDomain);
      if (verdict.eligible) {
        toProcess.push(site);
      } else {
        records.push({
          name: site.name, siteId: site.id,
          oldUrl: `https://${site.default_domain}`,
          newUrl: verdict.newUrl,
          status: 'skipped', reason: verdict.reason,
          dns: 'n/a', primary: 'n/a', ssl: 'n/a',
        });
      }
    }
  }

  logger.info(color.dim(`${toProcess.length} site(s) to process, ${records.length} skipped up front.`));

  const ctx = { config, cf, netlify, zoneId, opts };
  for (const site of toProcess) {
    try {
      records.push(await processSite(site, ctx));
    } catch (err) {
      records.push({
        name: site.name, siteId: site.id,
        oldUrl: `https://${site.default_domain}`, newUrl: `https://${site.name}.${config.rootDomain}`,
        status: 'failed', reason: err.message, dns: 'n/a', primary: 'n/a', ssl: 'n/a',
      });
      logger.err(`${site.name}: ${err.message}`);
    }
  }

  // Sort for a stable, readable output: processed first, then skipped.
  records.sort((a, b) => a.name.localeCompare(b.name));

  printSummary(records);
  const file = writeOutput(records, opts);
  logger.heading('Output');
  logger.info(`  ${color.cyan(file)}`);
  logger.info(`  ${color.dim('(also written to output/latest.json)')}`);
}

main().catch((err) => {
  console.error(`\n${color.red('Error:')} ${err.message}`);
  process.exit(1);
});
