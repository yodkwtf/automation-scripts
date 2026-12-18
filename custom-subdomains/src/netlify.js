// Thin Netlify REST API client. Uses the global fetch (Node 18+).

const BASE = 'https://api.netlify.com/api/v1';

export class NetlifyClient {
  constructor(token) {
    this.token = token;
  }

  async request(method, path, body) {
    const res = await fetch(`${BASE}${path}`, {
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
      const detail = data && data.message ? data.message : (typeof data === 'string' ? data : res.statusText);
      const error = new Error(`Netlify ${method} ${path} failed (${res.status}): ${detail}`);
      error.status = res.status;
      error.body = data;
      throw error;
    }
    return data;
  }

  // Returns every site on the account, following pagination.
  async listSites() {
    const perPage = 100;
    let page = 1;
    const all = [];
    for (;;) {
      const batch = await this.request('GET', `/sites?page=${page}&per_page=${perPage}`);
      if (!Array.isArray(batch) || batch.length === 0) break;
      all.push(...batch);
      if (batch.length < perPage) break;
      page += 1;
    }
    return all;
  }

  // Sets the primary custom domain for a site. domain_aliases is preserved by the caller.
  async setPrimaryDomain(siteId, customDomain, domainAliases) {
    return this.request('PATCH', `/sites/${siteId}`, {
      custom_domain: customDomain,
      domain_aliases: domainAliases,
    });
  }

  // Triggers Let's Encrypt provisioning for the site's domains.
  async provisionSSL(siteId) {
    return this.request('POST', `/sites/${siteId}/ssl`);
  }

  // Reads the current certificate state for the site.
  async getSSL(siteId) {
    return this.request('GET', `/sites/${siteId}/ssl`);
  }
}
