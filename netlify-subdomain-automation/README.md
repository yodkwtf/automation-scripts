# netlify-subdomain-automation

Attach `project-name.yourdomain.com` subdomains to your Netlify sites and create
the matching Cloudflare DNS records, with primary-domain and SSL handled for you.
For Netlify-hosted sites whose DNS is managed by Cloudflare.

```bash
cp .env.example .env     # add your Netlify + Cloudflare tokens
# edit config.json -> set rootDomain
node src/index.js --dry-run     # preview, no changes
node src/index.js               # all eligible personal projects
node src/index.js cinematica paywise   # only specific sites
```

Each run writes a report to `output/latest.json` mapping every site's old
`*.netlify.app` URL to its new subdomain URL, with a per-site status, for feeding
a downstream link update (e.g. a CMS).

Full walkthrough, including where to get each token: see [SETUP.md](SETUP.md).

- Requires Node.js 18+. No npm dependencies.
- Safe to re-run: sites already set up are detected and skipped.
- Reusable: change `rootDomain` and the tokens for any other domain or account.
