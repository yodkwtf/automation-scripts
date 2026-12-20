# Automation Scripts

A personal collection of  small, self-contained scripts to automate repetitive personal tasks, simplify workflows, and eliminate manual work. Each automation lives in its own folder with its scripts, configuration, and environment-specific files.

## Scripts

| Folder | What it does |
| --- | --- |
| [custom-subdomains](custom-subdomains/) | Attaches `project-name.yourdomain.com` subdomains to projects on Netlify, Vercel, and/or Render, creates the matching Cloudflare DNS records, attaches the domain, and verifies SSL. Writes a JSON report mapping each old URL to its new one. |
| [sanity-project-urls](sanity-project-urls/) | Reads the `custom-subdomains` report or any json of the same format and updates project documents in Sanity, swapping each old URL to its new subdomain URL (only for live, SSL-active projects). |

## Conventions

- Each script is a standalone folder: its own `README.md` / `SETUP.md`, config, and dependencies.
- Secrets go in a git-ignored `.env` per folder, never committed. See each folder's `.env.example`.
- Prefer zero or minimal dependencies so a script runs with just the language runtime.

## Getting started

Open the folder for the script you want and follow its `SETUP.md`. For example:

```bash
cd custom-subdomains
cat SETUP.md
```
