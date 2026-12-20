# Subdomain automation - setup guide

This tool attaches a `project-name.yourdomain.com` subdomain to each of your
projects hosted on **Netlify, Vercel, and/or Render**, creates the matching
Cloudflare DNS record, and verifies that HTTPS actually works.

DNS always lives in one Cloudflare zone. A provider is only active when its token
is set, so you can use one, two, or all three.

What it does per project:

1. Creates a Cloudflare `CNAME` record pointing `project-name` at the provider's target, proxied **off** (grey cloud).
2. Waits for that DNS record to resolve on public resolvers.
3. Attaches `project-name.yourdomain.com` to the project. On **Netlify** this sets it as the site's **primary** custom domain (the `*.netlify.app` URL then 301-redirects to it, once the certificate is active). On **Vercel** and **Render** it is added as a serving domain and the platform URL (`*.vercel.app` / `*.onrender.com`) keeps working. Netlify's free plan limits primary-domain changes to about 3 per hour, so large batches are spread over several passes (see "Large Netlify batches" below).
4. **Verifies the live certificate with a real TLS handshake** before marking the project done. Verification runs concurrently at the end (Phase 2), so one slow certificate never blocks the others.
5. Writes a JSON report mapping the old URL to the new URL for every project, so you can feed your CMS update from it.

It is safe to run repeatedly: anything already set up is detected and skipped.

The per-provider DNS targets (handled for you):

| Provider | CNAME target |
| --- | --- |
| Netlify | the site's own `project-name.netlify.app` |
| Vercel | `cname.vercel-dns.com` |
| Render | the service's own `project-name.onrender.com` |

## 1. Prerequisites

- **Node.js 18 or newer** (uses the built-in `fetch`; no npm packages to install). Check with `node --version`.
- Projects deployed on Netlify, Vercel, and/or Render, with tidy project names (so `project-name` maps cleanly to `project-name.yourdomain.com`).
- Your root domain's DNS managed by **Cloudflare**.

## 2. Get your Cloudflare API token (always required)

Cloudflare holds your DNS zone, so this token is always needed.

1. Log in to Cloudflare and open **My Profile > API Tokens**. Direct link: `https://dash.cloudflare.com/profile/api-tokens`.
2. Click **Create Token**.
3. Find the **Edit zone DNS** template and click **Use template**.
4. Under **Permissions**, confirm there is a row for **Zone / DNS / Edit**. Click **Add more** and add a second row **Zone / Zone / Read** (this lets the script find your zone by name).
5. Under **Zone Resources**, choose **Include / Specific zone /** and pick your root domain (e.g. `yourdomain.com`).
6. Click **Continue to summary**, then **Create Token**, and copy it.

If you would rather not grant **Zone:Read**, skip step 4 and instead copy your **Zone ID** from the Cloudflare **Overview** page for your domain (right-hand **API** panel) into `CLOUDFLARE_ZONE_ID` in `.env`.

## 3. Get a token for each host you use

Set at least one of these. Only providers with a token are active.

### Netlify

1. Log in to Netlify and open **User settings** (click your avatar, then **User settings**).
2. Go to the **Applications** section (also labelled **OAuth** in some accounts). Direct link: `https://app.netlify.com/user/applications#personal-access-tokens`.
3. Under **Personal access tokens**, click **New access token**, name it, then **Generate token**.
4. Copy it now - Netlify shows it only once. Put it in `NETLIFY_AUTH_TOKEN`.

### Vercel

1. Log in to Vercel and open **Account Settings > Tokens**. Direct link: `https://vercel.com/account/tokens`.
2. Click **Create Token**, name it, choose a scope and expiry, then create it.
3. Copy it into `VERCEL_TOKEN`.
4. Only if your projects live under a **Team** (not your personal account): open **Team Settings > General**, copy the **Team ID**, and set `VERCEL_TEAM_ID`.

### Render

1. Log in to Render and open **Account Settings > API Keys**. Direct link: `https://dashboard.render.com/u/settings#api-keys`.
2. Click **Create API Key**, name it, and create it.
3. Copy it into `RENDER_API_KEY`.

Keep all tokens private. The `.env` file they go in is git-ignored.

## 4. Configure the tool

From inside the project folder:

```bash
cp .env.example .env
```

Open `.env` and paste the Cloudflare token plus the host token(s) you use:

```
CLOUDFLARE_API_TOKEN=your-cloudflare-token
# CLOUDFLARE_ZONE_ID=optional-zone-id

NETLIFY_AUTH_TOKEN=your-netlify-token
VERCEL_TOKEN=your-vercel-token
# VERCEL_TEAM_ID=only-if-team-account
RENDER_API_KEY=your-render-key
```

Then open `config.json` and set your root domain:

```json
{
  "rootDomain": "yourdomain.com",
  "netlifySuffix": "netlify.app",
  "netlifyAttachMode": "primary",
  "cloudflare": { "proxied": false, "ttl": 1 },
  "timeouts": {
    "dnsPollSeconds": 180,
    "dnsPollIntervalSeconds": 5,
    "sslPollSeconds": 240,
    "sslPollIntervalSeconds": 10
  },
  "verifyConcurrency": 10,
  "dnsResolvers": ["1.1.1.1", "8.8.8.8"]
}
```

- `rootDomain` is the only value you must change. Everything else has sensible defaults.
- Keep `proxied: false`. Cloudflare's orange-cloud proxy intercepts the certificate challenge and is the usual cause of stuck SSL.
- `verifyConcurrency` is how many certificates are verified at once in Phase 2.
- `netlifySuffix` only affects Netlify; Vercel and Render targets are fixed.
- `netlifyAttachMode` controls how Netlify subdomains attach. `"primary"` (default) sets the subdomain as the primary custom domain so the `*.netlify.app` URL redirects to it; this is the only way to attach a subdomain to a fresh Netlify site, and it is capped at about **3 changes per hour** on the free plan (use `run-until-done.sh` for large batches). `"alias"` adds the subdomain as a domain alias instead, which has no rate limit, but Netlify only allows aliases on a site that **already has a primary custom domain**, so it does not work for brand-new sites. Vercel and Render ignore this setting (they always add a serving domain).
- The timeouts control how long the script waits for DNS and for the certificate before it gives up on a project and moves on. A project that times out is reported as `updated-ssl-pending`; just re-run later to finish it.

## 5. Run it

New here, read this section once. Coming back later and just need a command? Jump to the [Command cheat sheet](#command-cheat-sheet).

### First, a dry run

This makes no changes - it only shows what it would do and which projects it would skip and why. The commands in this guide use the `package.json` scripts (`npm start`, `npm run dry`, `npm run prune`); pass extra arguments after `--`.

```bash
npm run dry
```

### Then the one command that does everything

When the plan looks right, start this **single command** and walk away:

```bash
nohup ./run-until-done.sh > run.log 2>&1 &
```

That one line handles the whole job end to end, unattended:

- **Vercel and Render** projects are attached and verified on the **first pass** (no rate limit there).
- **Netlify** projects are attached at the plan's **~3 per hour**, automatically: each pass does what the hour allows, waits about an hour, and runs again, repeating until every project is done. You do not need to sit at your computer or re-run anything.
- It keeps running after you close the terminal (that is what `nohup ... &` does). Check progress any time with `tail -f run.log`, and it stops on its own once everything is finished.
- It survives network blips: a transient error (for example, no connectivity yet just after the machine wakes) makes a pass exit `20`, and the wrapper waits and retries instead of stopping.

**What each part of that command means** (so it is not a magic incantation):

| Part | What it does |
| --- | --- |
| `./run-until-done.sh` | The loop script: run a pass, wait, run again, until done. |
| `nohup` | "No hangup." Lets the job keep running even after you close the terminal window. |
| `> run.log 2>&1` | Send everything it prints (normal output `>` and errors `2>&1`) into the file `run.log` instead of the screen. |
| `&` | Run it in the background so you get your prompt back immediately. |

**What happens if you close the lid, unplug, or walk away.** The job runs whenever your Mac is **awake**, and pauses whenever it **sleeps** - automatically, with nothing for you to do. You never lose progress or have to redo anything.

| Situation | Does it keep working? |
| --- | --- |
| You close the terminal window (lid open) | Yes - `nohup` and `&` keep it alive |
| Lid open and you are using the Mac | Yes |
| Lid closed | No - the Mac sleeps, so it pauses; reopen the lid and within a minute it runs the next pass |
| On battery and left idle | May sleep and pause; wakes and continues when you come back |
| Plugged in, started with `caffeinate` (below) | Keeps running continuously |
| Fully powered off (battery died / shut down) | Stops - just run the start command again; it resumes from where it was |

The wait between passes is measured against the **real clock**, not awake time, so when the Mac wakes it checks the time and, if the next window is already due, runs the next pass **immediately** (within ~60s) rather than waiting out the remainder. So a nap only costs you the time the Mac was actually asleep.

**But a window that opens while the Mac is asleep is still missed** (nothing can run while it sleeps), and Netlify's 3/hour limit resets on real time. So to not waste any hourly windows on a big batch, keep the Mac **awake, plugged in, and lid open**. Start it with `caffeinate`, which asks macOS not to sleep while the job runs (it only holds on AC power, and it does not stop lid-close sleep, so stay plugged in and leave the lid open):

```bash
caffeinate -s nohup ./run-until-done.sh > run.log 2>&1 &
```

With a large batch (e.g. ~118 Netlify projects at 3/hour, roughly 40 hours of active passes), staying awake lets the passes run back-to-back. If the Mac does sleep, it still finishes on its own, just over more calendar time.

That is all you need. The rest of this section is optional.

### Watching, stopping, and re-running it

**Watch progress:**

```bash
tail -f run.log            # live log
pgrep -fl run-until-done   # confirm it is still running (shows the pid)
```

**Stop it.** Kill the loop, and separately kill a pass if one happens to be running at that moment:

```bash
pkill -f run-until-done.sh      # stop the hourly loop
pkill -f 'node src/index.js'    # stop a pass in progress (harmless if none)
```

This works whether the loop is between passes or mid-pass. (A plain `kill` on the background job only stops the wrapper; a `node` pass it already launched would keep going, which is why the second `pkill` is there.)

Stopping is always safe: every step is idempotent, so nothing is left half-broken. A project whose DNS record was created but not yet attached is simply finished on the next run.

**Re-run after stopping.** Just start the same command again; it resumes where it left off (already-attached projects are skipped, deferred ones are retried):

```bash
nohup ./run-until-done.sh > run.log 2>&1 &
```

**Narrow or re-tune it:**

```bash
./run-until-done.sh --provider netlify   # only Netlify
INTERVAL=3900 ./run-until-done.sh        # change the wait between passes (seconds)
```

### Optional: single passes by hand

If you would rather drive each pass yourself instead of using the wrapper:

```bash
npm start                                # one pass, all configured providers
npm start -- cinematica paywise          # only specific projects
npm start -- --sites cinematica,paywise
npm start -- --provider vercel           # limit to one or more providers
npm start -- --no-ssl-wait               # trigger SSL but do not wait to verify
```

A single pass sets up every eligible project (DNS, attach domain, trigger SSL), verifies all certificates concurrently at the end, and - if Netlify's hourly limit deferred some - exits with code `10` so you know to run it again later. The wrapper above is just this command on a loop.

### Why Netlify takes several passes

Netlify's free plan only lets a site's **primary custom domain** change about **3 times per hour, per account**, and that is the only way to attach a custom subdomain to a Netlify site (there is no alias shortcut for a site that has no primary custom domain yet). So a large batch cannot finish in one pass; the wrapper spreads it across hours for you. If you would rather avoid the wait entirely, a paid Netlify plan lifts the limit and the whole batch completes in a single pass.

## How projects are chosen in "all" mode

The script looks at every project on each active provider and classifies it:

| Project state | What happens |
| --- | --- |
| No custom domain yet (still only on the platform URL) | **Processed** - gets its subdomain |
| Already on `project-name.yourdomain.com` | **Skipped** - `already has its subdomain` |
| On some other `*.yourdomain.com` subdomain | **Skipped** - treated as already handled |
| Has an external custom domain (client sites, your main site) | **Skipped** - never touched |

Every project, processed or skipped, appears in the output report with its provider, status, and reason, so you can see exactly what happened.

In **selected mode** only the names you pass are considered, and only those appear in the report. As a safety net, a named project with an external custom domain is still skipped rather than overwritten.

If the same project name exists on two providers (both wanting `name.yourdomain.com`), the first one found wins and the other is reported as `failed` with a collision reason, so the script never fights itself over one DNS record. Rename one, or run them with separate `--provider` flags.

## The output file

After each run you get:

- `output/subdomains-<timestamp>.json` - a timestamped record of that run.
- `output/latest.json` - a copy of the most recent run, for your CMS automation to read from a stable path.

Shape:

```json
{
  "generatedAt": "2026-12-16T12:00:00.000Z",
  "mode": "all",
  "providers": ["netlify", "vercel", "render"],
  "dryRun": false,
  "count": 12,
  "sites": [
    {
      "provider": "netlify",
      "id": "...",
      "name": "cinematica",
      "oldUrl": "https://cinematica.netlify.app",
      "newUrl": "https://cinematica.yourdomain.com",
      "status": "updated",
      "reason": "done",
      "dns": "created",
      "primary": "set",
      "ssl": "active",
      "live": true
    }
  ]
}
```

Status values your CMS script can key off:

- `updated` - subdomain attached and SSL verified. Safe to swap the link.
- `updated-ssl-pending` - subdomain is live but the certificate was not valid yet within the timeout. Re-run to finish, then swap the link.
- `skipped` - not changed; see `reason`.
- `deferred` - not done yet because Netlify's hourly primary-domain limit was reached. Re-run later (or let `run-until-done.sh` do it); nothing is wrong.
- `dry-run` - planning only, nothing changed.
- `failed` - something went wrong (including a name collision); see `reason`.

Exit codes (used by `run-until-done.sh`): `0` fully finished, `10` some projects deferred by the hourly limit (run again later), `20` a transient/network error (the wrapper waits and retries), anything else a real problem that stops the wrapper.

The `primary` field shows how the domain was attached: `set` (made the primary domain, the default on Netlify) or `alias` (added as a serving domain, the only mode on Vercel/Render, and optional on Netlify when a primary custom domain already exists).

### Feeding the CMS: use `live`, not `status`

Do **not** filter on `status === "updated"`. `status` describes what *this pass* did, and the batch runs over many passes: a project attached in an earlier pass comes back as `skipped` ("already has its subdomain"), so by the time the whole batch is finished almost everything is `skipped`, not `updated`. Filtering on `updated` would miss nearly all of them.

Instead use the **`live`** boolean. It is `true` whenever the subdomain is attached and is the project's canonical URL, regardless of which pass did it (and `false` for `deferred`, `failed`, external-domain skips, and dry runs). So:

```js
// in the CMS updater, reading output/latest.json
sites.filter((s) => s.live).forEach((s) => updateLink(s.oldUrl, s.newUrl));
```

If you want to be strict and only swap a link once HTTPS is confirmed, add the `ssl` check (every pass re-confirms the certificate for already-attached projects, so this stays accurate):

```js
sites.filter((s) => s.live && s.ssl === 'active').forEach((s) => updateLink(s.oldUrl, s.newUrl));
```

Read `output/latest.json` after the run (or the wrapper) has finished. In the default "all providers, all projects" run it lists every project, so it is a complete picture; a `--provider` or named-project run only lists what it touched.

## Cleaning up stale DNS records (prune)

When you delete a project on its host, this tool does not automatically remove the
Cloudflare DNS record it created, so the zone can accumulate CNAMEs pointing at
dead deployments. The `prune` command finds and (optionally) removes them.

It is **safe by design**:

- It only looks at CNAMEs pointing to a known provider target (`*.netlify.app`, `cname.vercel-dns.com`, `*.onrender.com`). Your apex, `www`, email (MX/TXT), A records, and any CNAME to anything else are never touched.
- It only judges providers whose token is set (so it has the full project list to compare against); records for an unconfigured provider are reported as "skipped, cannot verify".
- It **reports only by default** and deletes nothing unless you pass `--delete`.

```bash
npm run prune                 # report stale records, change nothing
npm run prune -- --delete     # delete the stale records it found
```

How it decides something is stale:

- **Netlify / Render:** the CNAME points at a deployment host (`gone-project.netlify.app` / `.onrender.com`) that no current project has.
- **Vercel:** the subdomain has no current Vercel project of that name (Vercel domains all share one target, so this is matched by name and is best-effort).

Always run it without `--delete` first and eyeball the list. A report is written to `output/prune-<timestamp>.json`.

## Command cheat sheet

Every command you might need, in one place. Run them from inside the project folder.

**One-time setup**

```bash
node --version                     # confirm Node is v18 or newer
cp .env.example .env               # create your private token file, then edit it
# edit config.json and set rootDomain to your domain
```

**Preview (changes nothing)**

```bash
npm run dry                        # show what it would do and what it would skip
```

**Run it (the main thing)**

```bash
# start it in the background, unattended, until everything is done:
nohup ./run-until-done.sh > run.log 2>&1 &

# same, but also keep the Mac awake (only helps while plugged in):
caffeinate -s nohup ./run-until-done.sh > run.log 2>&1 &
```

**Watch it**

```bash
tail -f run.log                    # live progress (press Ctrl-C to stop watching; this does NOT stop the job)
pgrep -fl run-until-done           # is it still running? (prints the process id if so)
cat output/latest.json             # the latest report
```

**Stop it**

```bash
pkill -f run-until-done.sh         # stop the loop
pkill -f 'node src/index.js'       # stop a pass in progress (harmless if none)
```

**Resume after stopping** (safe to re-run any time; it skips what is done)

```bash
nohup ./run-until-done.sh > run.log 2>&1 &
```

**Run just part of it, or by hand**

```bash
npm start                                # one pass, every configured provider
npm start -- cinematica paywise          # only these projects
npm start -- --provider netlify          # only one provider (netlify, vercel, or render)
./run-until-done.sh --provider netlify   # loop, but only Netlify
INTERVAL=3900 ./run-until-done.sh        # change the wait between passes (seconds)
```

**Clean up stale DNS (after deleting a project on its host)**

```bash
npm run prune                      # report CNAMEs with no matching project (changes nothing)
npm run prune -- --delete          # delete those stale records
```

## Troubleshooting

| Symptom | What it means | Fix |
| --- | --- | --- |
| Project stuck on `updated-ssl-pending` | DNS or the certificate did not finish within the timeout | Re-run for that one project (`npm start -- <name>`); it skips straight to re-verifying SSL |
| Projects showing `deferred` / `can only be changed 3 times per hour` | Netlify's free plan caps primary-domain changes at ~3/hour; the rest are deferred to a later pass | Expected on a large batch. Use `./run-until-done.sh` to loop automatically until done, re-run manually each hour, or upgrade the Netlify plan to remove the limit |
| `provider reports a stale certificate` / "certificate parameter is required" | The project has an old certificate record (Netlify) | In Netlify, open the site's **Domain management > HTTPS**, reset or renew the certificate, then re-run |
| `name collides with the <provider> project ...` | Two projects of the same name want the same subdomain | Rename one project, or run each with its own `--provider` flag |
| `conflicting A/AAAA record(s)` | An `A` or `AAAA` record already exists on that hostname; a name cannot have both those and a `CNAME` | Remove the conflicting record in Cloudflare, then re-run |
| `No Cloudflare zone found` | The token cannot see the zone | Add **Zone:Read** to the token (step 2.4), or set `CLOUDFLARE_ZONE_ID` in `.env` |
| `Provider "x" was requested but its token is not set` | You passed `--provider x` without setting its token | Add the token to `.env`, or drop it from `--provider` |
| DNS never resolves | Nameservers may not point to Cloudflare, or the record landed in the wrong zone | Confirm the domain's nameservers point to Cloudflare and the record is in the expected zone; propagation is usually seconds to minutes but can take longer |
| HTTPS still fails in the browser after a reported success | The Cloudflare record is probably proxied (orange cloud) | Switch the record to grey-cloud (DNS only); if you enabled the proxy deliberately, start from DNS only so the host's certificate and Cloudflare's edge agree |
| Cloudflare **Error 1000 "DNS points to prohibited IP"** in the browser | The record is **proxied (orange cloud)**; Vercel/Netlify need DNS-only | In Cloudflare DNS, click the orange cloud next to that record to make it grey (DNS only), wait a minute, reload. The script keeps records it creates or updates grey, but does not retouch already-attached projects, so a hand-made orange record must be flipped manually |

## Reusing this for a different domain or account

Nothing is hard-coded to one site. To reuse it:

1. Change `rootDomain` in `config.json`.
2. Put the matching Cloudflare token and host token(s) in `.env`.

That is all - the same script works for any domain whose DNS is on Cloudflare, with projects on any mix of Netlify, Vercel, and Render.
