// Thin Sanity HTTP API client (query + mutate). Uses the global fetch (Node 18+).
// Docs: https://www.sanity.io/docs/http-api

export class SanityClient {
  constructor({ projectId, dataset, apiVersion, token }) {
    this.base = `https://${projectId}.api.sanity.io/v${apiVersion}`;
    this.dataset = dataset;
    this.token = token;
  }

  async request(method, path, body) {
    const res = await fetch(`${this.base}${path}`, {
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
      const detail = data?.error?.description || data?.error?.message || data?.message
        || (typeof data === 'string' ? data : res.statusText);
      const error = new Error(`Sanity ${method} ${path.split('?')[0]} failed (${res.status}): ${detail}`);
      error.status = res.status;
      throw error;
    }
    return data;
  }

  // Runs a GROQ query and returns the result array.
  async query(groq) {
    const data = await this.request('GET', `/data/query/${this.dataset}?query=${encodeURIComponent(groq)}`);
    return data?.result ?? [];
  }

  // Applies an array of mutation objects in one transaction.
  async mutate(mutations) {
    return this.request('POST', `/data/mutate/${this.dataset}?returnIds=true`, { mutations });
  }
}
