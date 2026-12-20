# custom-subdomains

Attach `project-name.yourdomain.com` subdomains to your projects on **Netlify,
Vercel, and/or Render**, create the matching Cloudflare DNS records, and handle
the domain attachment and SSL verification. DNS stays in one Cloudflare zone.

```bash
cp .env.example .env               # Cloudflare token + at least one host token
# edit config.json -> set rootDomain
npm run dry                        # preview, no changes

# the one command that does it all, unattended:
nohup ./run-until-done.sh > run.log 2>&1 &
tail -f run.log                    # watch it
```

That single command handles everything: Vercel and Render finish on the first
pass, and Netlify (capped by its free plan at ~3 primary-domain changes/hour) is
attached automatically a few per hour across repeated passes until done. It keeps
running after you close the terminal and stops on its own when finished.

Prefer to drive each pass yourself? Run `npm start` (optionally with project
names or flags after `--`, e.g. `npm start -- --provider vercel`); over-limit
Netlify projects come back as `deferred` and the run exits `10`, so you just run
it again later.

Each run writes a report to `output/latest.json` mapping every project's old
platform URL to its new subdomain URL, with a per-project `provider`, `status`,
and a `live` boolean. For a downstream link update (e.g. a CMS), filter on
`live` (optionally also `ssl === "active"`), not `status` - see SETUP.md.

**Clean up after deleting a project:** `npm run prune` reports stale Cloudflare
CNAMEs that no longer have a matching project (add `-- --delete` to remove them). It
only touches CNAMEs pointing at a provider target and never your apex/www/email.

Full walkthrough, including where to get each token: see [SETUP.md](SETUP.md).

- Requires Node.js 18+. No npm dependencies.
- Runs in two phases: set every project up, then verify all certificates concurrently so one slow cert never blocks the rest.
- Safe to re-run: projects already set up are detected and skipped.
- A provider is active only when its token is set; Cloudflare is always required.
- Reusable: change `rootDomain` and the tokens for any other domain or account.
