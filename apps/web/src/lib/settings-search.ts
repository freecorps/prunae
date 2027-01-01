import { REVIEW_SETTINGS, SETTING_GROUPS, type SettingField } from "@freecorps/prunae-core/profile";
import { matchesSearch } from "@/lib/list-search";

const FIELDS: readonly SettingField[] = REVIEW_SETTINGS;

/** Whether a review setting matches by its name, description, group or `.prunae.yaml` key. An empty search matches. */
export function settingMatches(field: SettingField, search: string): boolean {
  const group = SETTING_GROUPS.find((g) => g.id === field.group)?.label ?? "";
  return matchesSearch(`${group} ${field.label} ${field.description} ${field.key}`, search);
}

export function anySettingMatches(search: string): boolean {
  return FIELDS.some((field) => settingMatches(field, search));
}
