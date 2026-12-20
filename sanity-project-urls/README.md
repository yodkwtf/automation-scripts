# sanity-project-urls

Reads a JSON report (from `custom-subdomains`) and updates project documents in
**Sanity**: wherever a document still points at a project's old platform URL, it
rewrites that field to the new subdomain URL.

It only touches projects that are **`live` with `ssl: "active"`**, matches Sanity
documents by the old URL, and is **idempotent** (documents already on the new URL
are left alone), so it is safe to re-run.

```bash
cp .env.example .env     # add your Sanity write token
# edit config.json -> projectId, dataset, docType, urlField
npm run dry                     # preview, no changes
npm start                       # update Sanity from ../custom-subdomains/output/latest.json
npm start -- path/to.json       # or from a specific report (args after --)
```

Part of a two-step flow: run `custom-subdomains` first to attach the subdomains,
then run this to push the new URLs into Sanity. See [SETUP.md](SETUP.md).

- Requires Node.js 18+. No npm dependencies.
- Writes a report of what changed to `output/latest.json`.
- Config (projectId, dataset, docType, urlField) in `config.json`; token in `.env`.
