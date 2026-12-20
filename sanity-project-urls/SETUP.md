# sanity-project-urls - setup guide

Takes the JSON report produced by the `custom-subdomains` script and updates
project documents in **Sanity**: wherever a document still points at a project's
**old** URL (e.g. `cinematica.netlify.app`), it rewrites that field to the **new**
subdomain URL (e.g. `cinematica.yodkwtf.com`).

The point: after moving projects to custom subdomains, instead of editing dozens
of Sanity documents by hand, one command does it.

## The two-step workflow it belongs to

1. Run **`custom-subdomains`** - attaches the subdomains and writes a report to its `output/latest.json`.
2. Run **this** - reads that report and updates the URLs in Sanity.

A month or two later, when you add more projects, just run those two commands again.

## What it updates, and what it leaves alone

- It only considers a project when its report entry is **`live: true` and `ssl: "active"`** (the subdomain is attached and its certificate works). Anything not yet ready is skipped, so Sanity never gets pointed at a broken URL.
- It finds Sanity documents whose URL field currently equals the project's **old** URL, and sets it to the **new** URL. Matching ignores `https://`, `www.`, and trailing slashes, so it works however the URL was stored.
- It is **idempotent**: a document already on the new URL is detected (`already-current`) and not touched, so re-running is safe.
- A project with no matching Sanity document is reported as `not-found` (nothing to do).

## 1. Prerequisites

- **Node.js 18 or newer** (no npm packages to install). Check with `node --version`.
- A `custom-subdomains` report to read (its `output/latest.json`), or any JSON with the same shape.
- A **Sanity** project whose documents store each project's live URL in a known field.

## 2. Get a Sanity write token

1. Go to `https://sanity.io/manage` and open your project.
2. **API > Tokens > Add API token**.
3. Name it (e.g. `url-updater`), choose role **Editor** (needs write access), and create it.
4. Copy it now - Sanity shows it only once. It goes in `.env` as `SANITY_API_TOKEN`.

## 3. Find your project values

You need four values for `config.json`:

- **projectId** and **dataset**: on `sanity.io/manage` (project settings), or in your Studio's `sanity.config.*` file (`projectId`, `dataset`, usually `"production"`).
- **docType**: the schema type of your project documents (e.g. `project`, `work`, `portfolioItem`). Look in your Studio schema files, or leave it empty to search every document type.
- **urlField**: the field on those documents that holds the live URL (e.g. `liveUrl`, `url`, `link`, `website`). A nested field is written with a dot, e.g. `links.live`.

Not sure of the field name? Open one project document in your Studio, find the field showing the `.netlify.app` (or similar) URL, and use its field name.

## 4. Configure

```bash
cp .env.example .env
```

Put your token in `.env`:

```
SANITY_API_TOKEN=your-sanity-write-token
```

Edit `config.json`:

```json
{
  "sanity": {
    "projectId": "your-sanity-project-id",
    "dataset": "production",
    "apiVersion": "2024-10-01"
  },
  "docType": "project",
  "urlField": "liveUrl",
  "defaultInputFile": "../custom-subdomains/output/latest.json"
}
```

- `docType` can be left as `""` to match any document type.
- `urlField` supports a dot path for nested fields (`links.live`).
- `defaultInputFile` is where it reads the report from when you do not pass a path. The default points at the sibling `custom-subdomains` output.
- `apiVersion` is just a date; leave the default unless you have a reason to change it.

## 5. Run it

The commands below use the `package.json` scripts (`npm start`, `npm run dry`).

**Always dry-run first.** It shows exactly which documents it would change and changes nothing:

```bash
npm run dry
```

When it looks right, run it for real:

```bash
npm start
```

Use a specific report file instead of the default (pass arguments after `--`):

```bash
npm start -- /path/to/some-report.json
```

This run is quick and one-shot - there is no rate limit or background loop here (that is only the Netlify side, handled in `custom-subdomains`).

## What each project ends up as

| Status | Meaning |
| --- | --- |
| `updated` | Found document(s) on the old URL and rewrote them to the new URL |
| `would-update` | Dry run: would have updated these |
| `already-current` | Document(s) already on the new URL; nothing to do |
| `not-found` | No Sanity document matched this project's old or new URL |
| `skipped` | Report entry was not eligible (not live, or SSL not active, or missing URLs); see the reason |

## The output file

Each run writes a report to `output/latest.json` (and a timestamped copy), listing every project, its status, the reason, and the Sanity document ids touched. Shape:

```json
{
  "generatedAt": "2026-12-20T12:00:00.000Z",
  "inputFile": ".../custom-subdomains/output/latest.json",
  "dryRun": false,
  "docType": "project",
  "urlField": "liveUrl",
  "patchCount": 1,
  "counts": { "updated": 1, "already-current": 2, "not-found": 1, "skipped": 3 },
  "projects": [
    { "name": "cinematica", "oldUrl": "https://cinematica.netlify.app", "newUrl": "https://cinematica.yodkwtf.com", "status": "updated", "reason": "1 document(s)", "docIds": ["abc123"] }
  ]
}
```

## Command cheat sheet

Run from inside this folder.

```bash
# one-time setup
node --version                 # confirm Node is v18+
cp .env.example .env           # add your Sanity write token, then edit config.json

# use it
npm run dry                    # preview (changes nothing)
npm start                      # update Sanity from the default report
npm start -- path/to.json      # update from a specific report file (args after --)

# see results
cat output/latest.json         # the report of what changed
```

## Troubleshooting

| Symptom | What it means | Fix |
| --- | --- | --- |
| Everything is `not-found` | Wrong `urlField` or `docType`, or URLs stored in a different format | Open a project doc in your Studio and confirm the exact field name; try `docType: ""` to search all types |
| `Sanity ... failed (401/403)` | Token missing, wrong, or lacks write access | Recreate the token with the **Editor** role and update `.env` |
| `has no "sites" array` | The input file is not a custom-subdomains report | Point at the right file, or pass the path as an argument |
| A project is `skipped` | Its report entry is not `live` / `ssl: "active"` yet | Finish it in `custom-subdomains` first, then re-run this |
| Updated the wrong field | `urlField` points at a different field than intended | Fix `urlField` in `config.json`; re-running is safe |

## Reusing it later

Adding a project or two later is quick - two commands:

1. Attach the new subdomains:
   ```bash
   cd ../custom-subdomains && npm start
   ```
   A handful of projects finishes in one run. Only a large first-time batch needs the looped `./run-until-done.sh` (because of Netlify's 3/hour limit) - see that project's guide.
2. Push the new URLs into Sanity:
   ```bash
   cd ../sanity-project-urls && npm start
   ```

No manual Sanity editing - the config and these two commands are the whole process.
