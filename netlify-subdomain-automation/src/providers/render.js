// Render provider adapter. See netlify.js for the common interface contract.
//
// Render subdomains point at the service's own onrender.com host, and SSL is
// issued automatically once the custom domain is added and DNS resolves, so
// triggerSsl is a no-op. Render has no "primary domain" toggle; attachDomain
// adds the subdomain as a serving domain and the onrender.com URL keeps working.
// Only service types that support custom domains are listed.

const API = 'https://api.render.com';
const DOMAIN_CAPABLE_TYPES = new Set(['static_site', 'web_service']);

export class RenderProvider {
  constructor(config) {
    this.config = config;
    this.token = config.tokens.render;
  }

  get name() {
    return 'render';
  }

  isConfigured() {
    return Boolean(this.token);
  }

  async request(method, path, body) {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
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
      const detail = data?.message || (typeof data === 'string' ? data : res.statusText);
      const error = new Error(`Render ${method} ${path.split('?')[0]} failed (${res.status}): ${detail}`);
      error.status = res.status;
      throw error;
    }
    return data;
  }

  async listProjects() {
    const projects = [];
    let cursor;
    for (;;) {
      const path = `/v1/services?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const page = await this.request('GET', path);
      if (!Array.isArray(page) || page.length === 0) break;

      for (const item of page) {
        const service = item.service || item;
        if (item.cursor) cursor = item.cursor;
        if (!DOMAIN_CAPABLE_TYPES.has(service.type)) continue;

        const url = service.serviceDetails?.url || `https://${service.name}.onrender.com`;
        const host = url.replace(/^https?:\/\//, '').replace(/\/$/, '').toLowerCase();

        const domainsRes = await this.request('GET', `/v1/services/${service.id}/custom-domains?limit=100`);
        const domains = (Array.isArray(domainsRes) ? domainsRes : [])
          .map((d) => (d.customDomain || d).name)
          .filter(Boolean)
          .map((n) => n.toLowerCase());

        projects.push({
          provider: this.name,
          id: service.id,
          name: service.name,
          oldUrl: `https://${host}`,
          dnsTarget: host, // CNAME points at the service's own onrender.com host
          customDomains: domains,
          _raw: service,
        });
      }

      if (page.length < 100) break;
    }
    return projects;
  }

  async attachDomain(project, fqdn) {
    await this.request('POST', `/v1/services/${project.id}/custom-domains`, { name: fqdn });
    return { primary: 'added', note: 'the onrender.com URL still works' };
  }

  // Render provisions SSL automatically.
  async triggerSsl() {}
}
