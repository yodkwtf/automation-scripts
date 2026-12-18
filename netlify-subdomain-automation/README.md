# netlify-subdomain-automation

Attach `project-name.yourdomain.com` subdomains to your projects on **Netlify,
Vercel, and/or Render**, create the matching Cloudflare DNS records, and handle
the domain attachment and SSL verification. DNS stays in one Cloudflare zone.

```bash
cp .env.example .env     # Cloudflare token + at least one host token
# edit config.json -> set rootDomain
node src/index.js --dry-run          # preview, no changes
node src/index.js                    # all eligible projects, every configured provider
node src/index.js cinematica paywise # only specific projects
node src/index.js --provider vercel  # limit to one or more providers
```

Each run writes a report to `output/latest.json` mapping every project's old
platform URL to its new subdomain URL, with a per-project `provider` and
`status`, for feeding a downstream link update (e.g. a CMS).

Full walkthrough, including where to get each token: see [SETUP.md](SETUP.md).

- Requires Node.js 18+. No npm dependencies.
- Runs in two phases: set every project up, then verify all certificates concurrently so one slow cert never blocks the rest.
- Safe to re-run: projects already set up are detected and skipped.
- A provider is active only when its token is set; Cloudflare is always required.
- Reusable: change `rootDomain` and the tokens for any other domain or account.
