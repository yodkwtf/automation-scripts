// Thin Cloudflare API (v4) client. Uses the global fetch (Node 18+).

const BASE = 'https://api.cloudflare.com/client/v4';

export class CloudflareClient {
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

    const data = await res.json().catch(() => null);

    if (!res.ok || !data || data.success === false) {
      const errs = data && Array.isArray(data.errors)
        ? data.errors.map((e) => `${e.code}: ${e.message}`).join('; ')
        : res.statusText;
      const error = new Error(`Cloudflare ${method} ${path} failed (${res.status}): ${errs}`);
      error.status = res.status;
      error.body = data;
      throw error;
    }
    return data.result;
  }

  // Looks up the zone id for an exact domain name. Returns null if not found.
  async getZoneId(domain) {
    const result = await this.request('GET', `/zones?name=${encodeURIComponent(domain)}`);
    if (!result || result.length === 0) return null;
    return result[0].id;
  }

  // Finds an existing record by type and full name. Returns the record object or null.
  async findRecord(zoneId, type, name) {
    const result = await this.request(
      'GET',
      `/zones/${zoneId}/dns_records?type=${encodeURIComponent(type)}&name=${encodeURIComponent(name)}`,
    );
    return result && result.length ? result[0] : null;
  }

  // Lists all records on a given name, across types (used to detect conflicts).
  async listRecordsByName(zoneId, name) {
    return this.request('GET', `/zones/${zoneId}/dns_records?name=${encodeURIComponent(name)}`);
  }

  // Lists every record of a type in the zone, following pagination.
  async listRecords(zoneId, type) {
    const perPage = 100;
    let page = 1;
    const all = [];
    for (;;) {
      const typeParam = type ? `&type=${encodeURIComponent(type)}` : '';
      const batch = await this.request('GET', `/zones/${zoneId}/dns_records?per_page=${perPage}&page=${page}${typeParam}`);
      if (!Array.isArray(batch) || batch.length === 0) break;
      all.push(...batch);
      if (batch.length < perPage) break;
      page += 1;
    }
    return all;
  }

  async deleteRecord(zoneId, recordId) {
    return this.request('DELETE', `/zones/${zoneId}/dns_records/${recordId}`);
  }

  async createRecord(zoneId, { type, name, content, proxied, ttl }) {
    return this.request('POST', `/zones/${zoneId}/dns_records`, {
      type,
      name,
      content,
      proxied,
      ttl,
    });
  }

  async updateRecord(zoneId, recordId, { type, name, content, proxied, ttl }) {
    return this.request('PUT', `/zones/${zoneId}/dns_records/${recordId}`, {
      type,
      name,
      content,
      proxied,
      ttl,
    });
  }
}
