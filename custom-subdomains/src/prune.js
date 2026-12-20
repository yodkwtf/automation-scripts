#!/usr/bin/env node
// Finds (and optionally deletes) stale Cloudflare DNS records left behind when a
// project is deleted on its host, so the zone does not accumulate CNAMEs that
// point at dead deployments.
//
// SAFE BY DEFAULT: it only reports. Pass --delete to actually remove records.
// It only ever considers CNAMEs that point at a known provider target
// (*.netlify.app, cname.vercel-dns.com, *.onrender.com); it never touches your
// apex, www, email (MX/TXT), A records, or CNAMEs to anything else.
//
// Usage:
//   node src/prune.js             # report stale records, delete nothing
//   node src/prune.js --delete    # actually delete the stale records
//   node src/prune.js --help
//
// How "stale" is decided (only for providers whose token is set, so we have the
// full project list to compare against):
//   netlify / render : the CNAME points at a deployment host that no current
//                      project has (e.g. gone-project.onrender.com).
//   vercel           : the subdomain label has no current Vercel project of that
//                      name (Vercel domains all share cname.vercel-dns.com, so we
//                      match by name, which is best-effort).

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadConfig, projectRoot } from './config.js';
import { CloudflareClient } from './cloudflare.js';
import { NetlifyProvider } from './providers/netlify.js';
import { VercelProvider } from './providers/vercel.js';
import { RenderProvider } from './providers/render.js';
import { logger, color } from './logger.js';

function parseArgs(argv) {
  const opts = { del: false, help: false };
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--delete') opts.del = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

function printHelp() {
  console.log(`
prune - remove stale Cloudflare DNS records with no matching project

  node src/prune.js             Report stale records (changes nothing)
  node src/prune.js --delete    Delete the stale records
  node src/prune.js --help

Only CNAMEs pointing at a provider target are considered. Your apex, www,
email, and other records are never touched. See SETUP.md.
`);
}

const norm = (s) => String(s || '').replace(/\.$/, '').toLowerCase();

// Classifies a CNAME target to a provider, or null if it is not a provider host.
function providerOfTarget(content, netlifySuffix) {
  const c = norm(content);
  if (c === 'cname.vercel-dns.com') return 'vercel';
  if (c.endsWith('.onrender.com')) return 'render';
  if (c.endsWith(`.${netlifySuffix}`)) return 'netlify';
  return null;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const config = loadConfig();
  const cf = new CloudflareClient(config.tokens.cloudflare);
  const rootDomain = config.rootDomain;

  const providers = [new NetlifyProvider(config), new VercelProvider(config), new RenderProvider(config)]
    .filter((p) => p.isConfigured());
  const activeNames = providers.map((p) => p.name);

  logger.info(`${color.bold('prune')}  ${color.dim(`root domain: ${rootDomain} | providers: ${activeNames.join(', ') || 'none'}`)}`);
  if (!opts.del) logger.info(color.yellow('REPORT ONLY: nothing will be deleted. Pass --delete to remove.'));

  // Resolve the zone.
  let zoneId = process.env.CLOUDFLARE_ZONE_ID?.trim();
  if (!zoneId) {
    zoneId = await cf.getZoneId(rootDomain);
    if (!zoneId) throw new Error(`No Cloudflare zone found for "${rootDomain}".`);
  }

  // Gather current projects from every active provider.
  const expectedTargets = new Set(); // netlify/render deployment hosts that still exist
  const expectedVercelFqdns = new Set(); // vercel subdomains that still exist
  for (const provider of providers) {
    logger.info(color.dim(`fetching projects from ${provider.name}...`));
    const projects = await provider.listProjects();
    for (const p of projects) {
      if (provider.name === 'vercel') expectedVercelFqdns.add(`${p.name}.${rootDomain}`.toLowerCase());
      else expectedTargets.add(norm(p.dnsTarget));
    }
    logger.info(color.dim(`  ${projects.length} from ${provider.name}`));
  }

  // Scan CNAME records in the zone.
  const records = await cf.listRecords(zoneId, 'CNAME');
  const protectedNames = new Set([rootDomain.toLowerCase(), `www.${rootDomain}`.toLowerCase()]);

  const stale = [];
  const kept = [];
  const skipped = []; // records we deliberately did not judge

  for (const r of records) {
    const name = norm(r.name);
    const content = norm(r.content);

    if (!name.endsWith(`.${rootDomain}`) && name !== rootDomain) continue; // not in this zone's suffix
    if (protectedNames.has(name)) { skipped.push({ name, content, reason: 'protected (apex/www)' }); continue; }

    const provider = providerOfTarget(content, config.netlifySuffix);
    if (!provider) continue; // not a managed provider CNAME; leave it entirely alone

    if (!activeNames.includes(provider)) {
      skipped.push({ name, content, reason: `${provider} token not set; cannot verify` });
      continue;
    }

    let isStale;
    if (provider === 'vercel') isStale = !expectedVercelFqdns.has(name);
    else isStale = !expectedTargets.has(content); // netlify/render: deployment host gone

    if (isStale) stale.push({ id: r.id, name, content, provider });
    else kept.push({ name, content, provider });
  }

  // Report.
  logger.heading(`Found ${stale.length} stale record(s)`);
  for (const s of stale) {
    logger.info(`  ${color.yellow(s.name)}  ${color.dim('-> ' + s.content)}  ${color.dim('[' + s.provider + ', no matching project]')}`);
  }
  if (skipped.length) {
    logger.heading(`Skipped ${skipped.length} record(s) (not judged)`);
    for (const s of skipped) logger.info(`  ${color.dim(s.name)}  ${color.dim('(' + s.reason + ')')}`);
  }
  logger.info(color.dim(`\n${kept.length} managed record(s) have a matching project and were left as-is.`));

  // Delete if asked.
  let deleted = [];
  if (opts.del && stale.length) {
    logger.heading(`Deleting ${stale.length} stale record(s)...`);
    for (const s of stale) {
      try {
        await cf.deleteRecord(zoneId, s.id);
        deleted.push(s.name);
        logger.ok(`deleted ${s.name}`);
      } catch (err) {
        logger.err(`failed to delete ${s.name}: ${err.message}`);
      }
    }
  } else if (stale.length) {
    logger.info(color.yellow('\nRe-run with --delete to remove the stale records above.'));
  }

  // Write a report.
  const outDir = join(projectRoot, 'output');
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const payload = {
    generatedAt: new Date().toISOString(),
    rootDomain,
    providers: activeNames,
    deleted: opts.del,
    staleCount: stale.length,
    stale,
    skipped,
    deletedNames: deleted,
  };
  const file = join(outDir, `prune-${stamp}.json`);
  writeFileSync(file, JSON.stringify(payload, null, 2));
  logger.heading('Output');
  logger.info(`  ${color.cyan(file)}`);
}

main().catch((err) => {
  console.error(`\n${color.red('Error:')} ${err.message}`);
  process.exit(1);
});
