import type { HostApi } from '../../../contracts/extensions.ts';
import { briefs } from './brief.ts';
import { catalogTools } from './catalog.ts';
import { organizationPlan, renameProjectSettings } from './plan.ts';

export function registerOrganization(host: HostApi, names: () => Record<string, unknown>, keep: (names: Record<string, unknown>) => void) {
  const evidence = briefs(host);
  const catalog = catalogTools(host, evidence.refresh);
  host.tool(catalog.tool);
  host.tool(evidence.tool);
  host.tool(organizationPlan(host, {
    names,
    rename: entries => {
      const current = { ...names() };
      return renameProjectSettings(current, entries, () => keep(current));
    }
  }, catalog.group, id => {
    catalog.refresh(id);
    evidence.refresh(id);
  }));
}
