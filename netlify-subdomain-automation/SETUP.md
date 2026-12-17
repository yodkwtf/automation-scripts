# Netlify subdomain automation - setup guide

This tool attaches a `project-name.yourdomain.com` subdomain to each of your
Netlify sites and creates the matching Cloudflare DNS record, then verifies that
HTTPS actually works. It is the scripted version of the manual steps in the
"Publish Your Projects on Custom Subdomains" guide.

What it does per site:

1. Creates a Cloudflare `CNAME` record: `project-name` -> `project-name.netlify.app`, proxied **off** (grey cloud).
2. Waits for that DNS record to resolve on public resolvers.
3. Sets `project-name.yourdomain.com` as the site's **primary** domain in Netlify (the `*.netlify.app` URL stays alive and 301-redirects to it).
4. Triggers SSL provisioning and **verifies the live certificate with a real TLS handshake** before marking the site done.
5. Writes a JSON report mapping the old URL to the new URL for every site, so you can feed your CMS update from it.

It is safe to run repeatedly: anything already set up is detected and skipped.



## 1. Prerequisites

- **Node.js 18 or newer** (uses the built-in `fetch`; no npm packages to install). Check with `node --version`.
- Your projects deployed on **Netlify** with tidy site names (so `project-name.netlify.app` maps cleanly to `project-name.yourdomain.com`).
- Your root domain's DNS managed by **Cloudflare**.



## 2. Get your Netlify access token

1. Log in to Netlify and open **User settings** (click your avatar, then **User settings**).
2. Go to the **Applications** section (also labelled **OAuth** in some accounts). Direct link: `https://app.netlify.com/user/applications#personal-access-tokens`.
3. Under **Personal access tokens**, click **New access token**.
4. Give it a description (e.g. `subdomain-automation`), optionally set an expiry, then **Generate token**.
5. Copy the token now - Netlify shows it only once.

Note: a personal access token has the same permissions as your account, so keep it private. The `.env` file it goes in is git-ignored.



## 3. Get your Cloudflare API token

1. Log in to Cloudflare and open **My Profile > API Tokens**. Direct link: `https://dash.cloudflare.com/profile/api-tokens`.
2. Click **Create Token**.
3. Find the **Edit zone DNS** template and click **Use template**.
4. Under **Permissions**, confirm there is a row for **Zone / DNS / Edit**. Click **Add more** and add a second row **Zone / Zone / Read** (this lets the script find your zone by name).
5. Under **Zone Resources**, choose **Include / Specific zone /** and pick your root domain (e.g. `yourdomain.com`).
6. Click **Continue to summary**, then **Create Token**, and copy it.

If you would rather not grant **Zone:Read**, skip step 4 and instead copy your **Zone ID** from the Cloudflare **Overview** page for your domain (right-hand **API** panel) into `CLOUDFLARE_ZONE_ID` in `.env`.



## 4. Configure the tool

From inside the `netlify-subdomain-automation` folder:

```bash
cp .env.example .env
```

Open `.env` and paste your two tokens:

```
NETLIFY_AUTH_TOKEN=your-netlify-token
CLOUDFLARE_API_TOKEN=your-cloudflare-token
# CLOUDFLARE_ZONE_ID=optional-zone-id
```

Then open `config.json` and set your root domain:

```json
{
  "rootDomain": "yourdomain.com",
  "netlifySuffix": "netlify.app",
  "cloudflare": { "proxied": false, "ttl": 1 },
  "timeouts": {
    "dnsPollSeconds": 180,
    "dnsPollIntervalSeconds": 5,
    "sslPollSeconds": 240,
    "sslPollIntervalSeconds": 10
  },
  "dnsResolvers": ["1.1.1.1", "8.8.8.8"]
}
```

- `rootDomain` is the only value you must change. Everything else has sensible defaults.
- Keep `proxied: false`. Cloudflare's orange-cloud proxy intercepts Netlify's certificate challenge and is the usual cause of stuck SSL.
- The timeouts control how long the script waits for DNS and for the certificate before it gives up on a site and moves on. A site that times out is reported as `updated-ssl-pending`; just re-run later to finish it.



## 5. Run it

Always start with a dry run. It makes no changes - it only shows what it would do and which sites it would skip and why.

```bash
node src/index.js --dry-run
```

When the plan looks right, run it for real.

**All eligible personal projects:**

```bash
node src/index.js
```

**Only specific projects** (by their Netlify site name):

```bash
node src/index.js cinematica paywise
# or
node src/index.js --sites cinematica,paywise
```

**Trigger SSL but do not wait around to verify it** (faster; verify on a later run):

```bash
node src/index.js --no-ssl-wait
```



## How sites are chosen in "all" mode

The script looks at every site on your Netlify account and classifies each one:

| Site state | What happens |
| --- | --- |
| No custom domain yet (still on `*.netlify.app`) | **Processed** - gets its subdomain |
| Already on `project-name.yourdomain.com` | **Skipped** - `already has its subdomain` |
| On some other `*.yourdomain.com` subdomain | **Skipped** - treated as already handled |
| Has an external custom domain (client sites, your main site) | **Skipped** - never touched |

Every site, processed or skipped, appears in the output report with its status and the reason, so you can see exactly what happened.

In **selected mode** only the names you pass are considered, and only those appear in the report. As a safety net, a named site that has an external custom domain is still skipped rather than overwritten.



## The output file

After each run you get:

- `output/subdomains-<timestamp>.json` - a timestamped record of that run.
- `output/latest.json` - a copy of the most recent run, for your CMS automation to read from a stable path.

Shape:

```json
{
  "generatedAt": "2026-12-16T12:00:00.000Z",
  "mode": "all",
  "dryRun": false,
  "count": 12,
  "sites": [
    {
      "name": "cinematica",
      "siteId": "...",
      "oldUrl": "https://cinematica.netlify.app",
      "newUrl": "https://cinematica.yourdomain.com",
      "status": "updated",
      "reason": "done",
      "dns": "created",
      "primary": "set",
      "ssl": "active"
    }
  ]
}
```

Status values your CMS script can key off:

- `updated` - subdomain set as primary and SSL verified. Safe to swap the link.
- `updated-ssl-pending` - subdomain is live but the certificate was not valid yet within the timeout. Re-run to finish, then swap the link.
- `skipped` - not changed; see `reason`.
- `dry-run` - planning only, nothing changed.
- `failed` - something went wrong; see `reason`.

For the CMS update, filter to `status === "updated"` and map `oldUrl` to `newUrl`.



## Troubleshooting

| Symptom | What it means | Fix |
| --- | --- | --- |
| Site stuck on `updated-ssl-pending` | DNS or the certificate did not finish within the timeout | Re-run for that one site (`node src/index.js <name>`); it skips straight to re-verifying SSL |
| `Netlify reports a stale certificate` / "certificate parameter is required" | The site has an old certificate record | In Netlify, open the site's **Domain management > HTTPS**, reset or renew the certificate, then re-run |
| `conflicting A/AAAA record(s)` | An `A` or `AAAA` record already exists on that hostname; a name cannot have both those and a `CNAME` | Remove the conflicting record in Cloudflare, then re-run |
| `No Cloudflare zone found` | The token cannot see the zone | Add **Zone:Read** to the token (step 3.4), or set `CLOUDFLARE_ZONE_ID` in `.env` (step 3, last line) |
| DNS never resolves | Nameservers may not point to Cloudflare, or the record landed in the wrong zone | Confirm the domain's nameservers point to Cloudflare and the record is in the expected zone; propagation is usually seconds to minutes but can take longer |
| HTTPS still fails in the browser after a reported success | The Cloudflare record is probably proxied (orange cloud) | Switch the record to grey-cloud (DNS only); if you enabled the proxy deliberately, start from DNS only so Netlify's certificate and Cloudflare's edge agree |



## Reusing this for a different domain or account

Nothing is hard-coded to one site. To reuse it:

1. Change `rootDomain` in `config.json`.
2. Put the matching Netlify and Cloudflare tokens in `.env`.

That is all - the same script works for any Netlify account whose DNS is on Cloudflare.
