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

  // Attaches the subdomain. Two modes (config.netlifyAttachMode):
  //   'alias'   - add it as a domain alias (default). Not subject to the free
  //               plan's "custom_domain can only change 3 times per hour" limit.
  //               The .netlify.app URL stays primary and keeps working.
  //   'primary' - set it as the primary custom domain (the .netlify.app URL then
  //               redirects to it), subject to that 3/hour limit.
  async attachDomain(project, fqdn) {
    const existing = (project._raw.domain_aliases || []).map((a) => a.toLowerCase());

    if (this.config.netlifyAttachMode === 'primary') {
      const aliases = new Set(existing);
      aliases.delete(fqdn);
      await this.client.setPrimaryDomain(project.id, fqdn, Array.from(aliases));
      return { primary: 'set', note: `the ${this.config.netlifySuffix} URL now redirects to it` };
    }

    const aliases = Array.from(new Set([...existing, fqdn]));
    await this.client.setDomainAliases(project.id, aliases);
    return { primary: 'alias', note: `the ${this.config.netlifySuffix} URL stays primary` };
  }

  // Netlify needs an explicit provisioning trigger.
  async triggerSsl(project) {
    await this.client.provisionSSL(project.id);
  }
}
