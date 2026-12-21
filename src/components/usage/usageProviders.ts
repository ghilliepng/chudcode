/** The fork's usage provider presentation, for the three providers Chud Code's roadmap routes to. */
import type { DriverKind } from '../roadmap/ui';
import type { UsageProviderKind } from './usageLimits';

export const PROVIDER_PRESENTATION: Record<UsageProviderKind, { label: string; color: string; driverKind: DriverKind }> = {
  codex: { label: 'GPT', color: '#10a37f', driverKind: 'codex' },
  claude: { label: 'Claude', color: '#d97757', driverKind: 'claudeAgent' },
  antigravity: { label: 'Gemini', color: '#8c7bd1', driverKind: 'antigravity' },
};

export const PROVIDER_ORDER = Object.keys(PROVIDER_PRESENTATION) as UsageProviderKind[];
