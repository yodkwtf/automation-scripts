// Vercel provider adapter. See netlify.js for the common interface contract.
//
// Vercel subdomains point at the shared CNAME target cname.vercel-dns.com, and
// SSL is provisioned automatically once the domain is added and DNS resolves,
// so triggerSsl is a no-op. Vercel has no single "primary domain" toggle, so
// attachDomain simply adds the subdomain as a serving domain; the *.vercel.app
// URL keeps working.

const API = 'https://api.vercel.com';
const CNAME_TARGET = 'cname.vercel-dns.com';

export class VercelProvider {
  constructor(config) {
    this.config = config;
    this.token = config.tokens.vercel;
    this.teamId = config.vercelTeamId || '';
  }

  get name() {
    return 'vercel';
  }

  isConfigured() {
    return Boolean(this.token);
  }

  // Appends the teamId query param (when set) to any path.
  withTeam(path, extra = '') {
    const params = [];
    if (this.teamId) params.push(`teamId=${encodeURIComponent(this.teamId)}`);
    if (extra) params.push(extra);
    const sep = path.includes('?') ? '&' : '?';
    return params.length ? `${path}${sep}${params.join('&')}` : path;
  }

  async request(method, path, body) {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const detail = data?.error?.message || (typeof data === 'string' ? data : res.statusText);
      const error = new Error(`Vercel ${method} ${path.split('?')[0]} failed (${res.status}): ${detail}`);
      error.status = res.status;
      throw error;
    }
    return data;
  }

  async listProjects() {
    const projects = [];
    let until;
    for (;;) {
      const extra = `limit=100${until ? `&until=${until}` : ''}`;
      const data = await this.request('GET', this.withTeam('/v9/projects', extra));
      const batch = data.projects || [];
      for (const p of batch) {
        const domainsData = await this.request('GET', this.withTeam(`/v9/projects/${p.id}/domains`));
        const domains = (domainsData.domains || []).map((d) => d.name.toLowerCase());
        const vercelHost = domains.find((d) => d.endsWith('.vercel.app')) || `${p.name}.vercel.app`;
        const customDomains = domains.filter((d) => !d.endsWith('.vercel.app'));
        projects.push({
          provider: this.name,
          id: p.id,
          name: p.name,
          oldUrl: `https://${vercelHost}`,
          dnsTarget: CNAME_TARGET,
          customDomains,
          _raw: p,
        });
      }
      const next = data.pagination?.next;
      if (!next) break;
      until = next;
    }
    return projects;
  }

  async attachDomain(project, fqdn) {
    await this.request('POST', this.withTeam(`/v10/projects/${project.id}/domains`), { name: fqdn });
    return { primary: 'added', note: 'the vercel.app URL still works' };
  }

  // Vercel provisions SSL automatically.
  async triggerSsl() {}
}
