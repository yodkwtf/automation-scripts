// Netlify provider adapter. Wraps the Netlify REST client in the common
// provider interface used by the orchestrator.
//
// Common interface every provider implements:
//   get name()               -> provider id string
//   isConfigured()           -> boolean (token present)
//   async listProjects()     -> normalized project[]
//   async attachDomain(p, f) -> { primary, note }   attaches fqdn `f` to project `p`
//   async triggerSsl(p)      -> void                 triggers cert provisioning if needed
//
// Normalized project:
//   { provider, id, name, oldUrl, dnsTarget, customDomains[], _raw }

import { NetlifyClient } from '../netlify.js';

export class NetlifyProvider {
  constructor(config) {
    this.config = config;
    this.token = config.tokens.netlify;
    this.client = this.token ? new NetlifyClient(this.token) : null;
  }

  get name() {
    return 'netlify';
  }

  isConfigured() {
    return Boolean(this.token);
  }

  async listProjects() {
    const sites = await this.client.listSites();
    return sites.map((s) => {
      const defaultHost = (s.default_domain || `${s.name}.${this.config.netlifySuffix}`).toLowerCase();
      const all = [];
      if (s.custom_domain) all.push(s.custom_domain.toLowerCase());
      for (const alias of s.domain_aliases || []) all.push(alias.toLowerCase());
      const customDomains = all.filter((d) => d && d !== defaultHost);
      return {
        provider: this.name,
        id: s.id,
        name: s.name,
        oldUrl: `https://${defaultHost}`,
        dnsTarget: defaultHost, // CNAME points at the site's own netlify.app host
        customDomains,
        _raw: s,
      };
    });
  }

  // Netlify has a true primary-domain concept: set it, preserving aliases.
  async attachDomain(project, fqdn) {
    const aliases = new Set((project._raw.domain_aliases || []).map((a) => a));
    aliases.delete(fqdn);
    await this.client.setPrimaryDomain(project.id, fqdn, Array.from(aliases));
    return { primary: 'set', note: `the ${this.config.netlifySuffix} URL now redirects to it` };
  }

  // Netlify needs an explicit provisioning trigger.
  async triggerSsl(project) {
    await this.client.provisionSSL(project.id);
  }
}
