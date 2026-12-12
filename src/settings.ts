import { kvs } from '@forge/kvs';

export interface AppSettings {
  /** Space keys the admin marked as clinical content for impact mapping. */
  clinicalSpaceKeys: string[];
  /** When true, sync may create Jira work items and page notices. */
  autoCreateResponses: boolean;
  /** Optional openFDA API key (raises rate limits; not required). */
  openfdaApiKey?: string;
  /** Jira project key responses are created in. */
  responseProjectKey?: string;
  /** Setup wizard completed. */
  setupComplete: boolean;
}

/** Settings safe to return to browser clients: never includes secrets. */
export type ClientAppSettings = Omit<AppSettings, 'openfdaApiKey'> & {
  hasOpenfdaApiKey: boolean;
};

const KEY = 'settings';

export const DEFAULT_SETTINGS: AppSettings = {
  clinicalSpaceKeys: [],
  autoCreateResponses: false,
  setupComplete: false,
};

/** Strip server-only secrets before returning settings to a UI client. */
export function sanitizeSettingsForClient(
  settings: AppSettings & { hasOpenfdaApiKey?: boolean },
): ClientAppSettings {
  const hasKey = Boolean(settings.openfdaApiKey) || settings.hasOpenfdaApiKey === true;
  const rest = { ...settings };
  delete rest.openfdaApiKey;
  return {
    ...rest,
    hasOpenfdaApiKey: hasKey,
  };
}

export async function getSettings(): Promise<AppSettings> {
  const stored = (await kvs.get(KEY)) as Partial<AppSettings> | undefined;
  return { ...DEFAULT_SETTINGS, ...(stored ?? {}) };
}

export async function saveSettings(
  patch: Partial<AppSettings> & { clearOpenfdaApiKey?: boolean },
): Promise<AppSettings> {
  const existing = await getSettings();
  const { clearOpenfdaApiKey, ...rest } = patch;
  const next: AppSettings = { ...existing, ...rest };
  delete (next as AppSettings & { hasOpenfdaApiKey?: boolean }).hasOpenfdaApiKey;
  if (clearOpenfdaApiKey) {
    delete next.openfdaApiKey;
  } else if (patch.openfdaApiKey === undefined || patch.openfdaApiKey === '') {
    if (existing.openfdaApiKey) next.openfdaApiKey = existing.openfdaApiKey;
    else delete next.openfdaApiKey;
  }
  await kvs.set(KEY, next);
  return next;
}
