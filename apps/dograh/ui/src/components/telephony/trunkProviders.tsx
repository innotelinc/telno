"use client";

import type { ComponentType } from "react";

import type { TelephonyConfigurationDetail } from "@/client/types.gen";

/**
 * Per-provider pieces of the trunk editor.
 *
 * A trunk itself is provider-agnostic — a name, an on/off switch and the
 * numbers pinned to it — so `TrunkCard` renders all of that generically. What
 * differs is `settings`, which the backend validates against that provider's
 * `ProviderSpec.trunk_settings_cls`. A provider with no entry here still gets
 * a working card with name and enabled; add an entry only when its trunks
 * carry settings the customer has to fill in.
 */

export interface TrunkSettings {
  [key: string]: unknown;
}

export interface TrunkSettingsFieldsProps {
  configuration: TelephonyConfigurationDetail;
  settings: TrunkSettings;
  onChange: (patch: TrunkSettings) => void;
  disabled?: boolean;
}

export interface TrunkProviderUi {
  /** Settings a brand-new trunk starts with. */
  initialSettings: (configuration: TelephonyConfigurationDetail) => TrunkSettings;
  /** Extra form fields, rendered under the name and enabled controls. */
  Fields?: ComponentType<TrunkSettingsFieldsProps>;
  /** Mirrors the provider's server-side trunk schema; message or null. */
  validate?: (name: string, settings: TrunkSettings) => string | null;
  /** One line under the trunk name in the list. */
  summarize?: (settings: TrunkSettings) => string;
}


const FALLBACK: TrunkProviderUi = {
  initialSettings: () => ({}),
};

const TRUNK_PROVIDER_UI: Record<string, TrunkProviderUi> = {};

export function trunkProviderUi(provider: string): TrunkProviderUi {
  return TRUNK_PROVIDER_UI[provider] ?? FALLBACK;
}
