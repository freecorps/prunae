import {
  PROFILE_SOURCE_LABELS,
  REVIEW_SETTINGS,
  SETTING_GROUPS,
  fileMayOverride,
  formatSettingValue,
  type ProfileLayer,
  type ProfileSource,
  type RepoFileOverrides,
  type ReviewProfile,
  type SettingField,
  type SettingKey,
} from "@freecorps/prunae-core/profile";
import { ChevronDown, Lock, RotateCcw } from "lucide-react";
import { useId, useState } from "react";
import { Tag } from "@/components/reviews/review-badges";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SELECT_TRIGGER_CLASS,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { settingMatches } from "@/lib/settings-search";
import { cn } from "@/lib/utils";
import { resolveScope, type LowerLayers, type ProfileScope } from "./scope";

/**
 * A review-profile layer editor generated from the settings descriptor (`REVIEW_SETTINGS`): every setting shows the
 * value it inherits and where from, and can be overridden or reset to inherited. Adding a setting to the descriptor
 * adds its row here.
 */

const FIELDS: readonly SettingField[] = REVIEW_SETTINGS;

function without(layer: ProfileLayer, key: SettingKey): ProfileLayer {
  const next = { ...layer };
  delete next[key];
  return next;
}

/** What a key would be if the edited layer did not set it. */
function inheritedOf(scope: ProfileScope, layer: ProfileLayer, lower: LowerLayers, key: SettingKey) {
  const resolved = resolveScope(scope, without(layer, key), lower);
  return { value: resolved.values[key] as unknown, source: resolved.sources[key], level: resolved.level };
}

export function SourceTag({ source, level }: { source: ProfileSource; level?: string }) {
  return (
    <Tag tone={source === "default" ? "muted" : "ember"}>
      {source === "default" && level ? `${level} preset` : PROFILE_SOURCE_LABELS[source]}
    </Tag>
  );
}

export interface ProfileEditorProps {
  scope: ProfileScope;
  /** The edited layer (a draft). */
  layer: ProfileLayer;
  lower?: LowerLayers;
  onChange: (next: ProfileLayer) => void;
  /** Set: cost keys `.prunae.yaml` may not change are marked "dashboard only". */
  repoFileOverrides?: RepoFileOverrides;
  disabled?: boolean;
  /** Only the settings that match are shown. The others stay mounted: one may hold text not in the layer yet. */
  search?: string;
}

export function ProfileEditor({
  scope,
  layer,
  lower = {},
  onChange,
  repoFileOverrides,
  disabled,
  search = "",
}: ProfileEditorProps) {
  return (
    <div className="flex flex-col gap-5">
      {SETTING_GROUPS.map((group) => {
        const fields = FIELDS.filter((f) => f.group === group.id);
        if (fields.length === 0) return null;
        return (
          <fieldset
            key={group.id}
            hidden={!fields.some((field) => settingMatches(field, search))}
            className="m-0 min-w-0 border-0 p-0"
          >
            <legend className="mb-1 p-0 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
              {group.label}
            </legend>
            <ul className="m-0 list-none divide-y divide-border border-t border-border p-0">
              {fields.map((field) => (
                <SettingRow
                  key={field.key}
                  field={field}
                  scope={scope}
                  layer={layer}
                  lower={lower}
                  onChange={onChange}
                  locked={
                    repoFileOverrides !== undefined && !fileMayOverride(field.key as SettingKey, repoFileOverrides)
                  }
                  disabled={disabled ?? false}
                  hidden={!settingMatches(field, search)}
                />
              ))}
            </ul>
          </fieldset>
        );
      })}
    </div>
  );
}

function SettingRow({
  field,
  scope,
  layer,
  lower,
  onChange,
  locked,
  disabled,
  hidden,
}: {
  field: SettingField;
  scope: ProfileScope;
  layer: ProfileLayer;
  lower: LowerLayers;
  onChange: (next: ProfileLayer) => void;
  locked: boolean;
  disabled: boolean;
  hidden: boolean;
}) {
  const key = field.key as SettingKey;
  const id = useId();
  const overridden = Object.hasOwn(layer, key);
  const inherited = inheritedOf(scope, layer, lower, key);
  const wide = field.kind.type === "globs" || (field.kind.type === "text" && field.kind.multiline === true);
  const set = (value: unknown) => onChange({ ...layer, [key]: value } as ProfileLayer);
  const reset = () => onChange(without(layer, key));
  const override = () => {
    const start = inherited.value ?? (field.kind.type === "text" ? "" : undefined);
    set(Array.isArray(start) ? [...(start as string[])] : start);
  };

  const control = overridden ? (
    <SettingControl id={id} field={field} value={layer[key]} onChange={set} disabled={disabled} />
  ) : null;

  return (
    <li hidden={hidden} className="py-2.5">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <label htmlFor={overridden ? id : undefined} className="text-[13px]" id={`${id}-label`}>
              {field.label}
            </label>
            {locked ? (
              <span
                className="inline-flex text-muted-foreground"
                title="Dashboard only: .prunae.yaml cannot change this setting"
              >
                <Lock className="size-3" aria-hidden="true" />
                <span className="sr-only">Dashboard only</span>
              </span>
            ) : null}
          </div>
          <p className="text-[12px] text-muted-foreground">{field.description}</p>
          {overridden ? (
            <p className="mt-0.5 text-[11.5px] text-muted-foreground">
              Overrides <span className="font-mono text-foreground/80">{formatSettingValue(key, inherited.value)}</span>{" "}
              from{" "}
              {inherited.source === "default"
                ? `the ${inherited.level} preset`
                : PROFILE_SOURCE_LABELS[inherited.source]}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
          {overridden ? (
            <>
              {!wide ? control : null}
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                className="pressable size-7 text-muted-foreground hover:text-foreground"
                aria-label={`Reset ${field.label} to inherited`}
                title="Reset to inherited"
                disabled={disabled}
                onClick={reset}
              >
                <RotateCcw className="size-3.5" aria-hidden="true" />
              </Button>
            </>
          ) : (
            <>
              <span
                className="max-w-48 truncate font-mono text-[12px] text-foreground/80 tabular-nums"
                aria-label={`${field.label}: ${formatSettingValue(key, inherited.value)} (inherited)`}
              >
                {formatSettingValue(key, inherited.value)}
              </span>
              <SourceTag source={inherited.source} level={inherited.level} />
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="pressable h-7 px-2 text-[12px] text-muted-foreground hover:text-foreground"
                aria-label={`Override ${field.label}`}
                disabled={disabled}
                onClick={override}
              >
                Override
              </Button>
            </>
          )}
        </div>
      </div>
      {overridden && wide ? <div className="mt-2">{control}</div> : null}
    </li>
  );
}

function SettingControl({
  id,
  field,
  value,
  onChange,
  disabled,
}: {
  id: string;
  field: SettingField;
  value: unknown;
  onChange: (value: unknown) => void;
  disabled: boolean;
}) {
  const kind = field.kind;
  switch (kind.type) {
    case "enum":
      return (
        <Select value={typeof value === "string" ? value : ""} disabled={disabled} onValueChange={onChange}>
          <SelectTrigger id={id} size="sm" className="h-7 w-36 font-mono text-[12px]" aria-label={field.label}>
            <SelectValue placeholder="—" />
          </SelectTrigger>
          <SelectContent position="popper" align="end">
            {kind.options.map((option) => (
              <SelectItem key={option} value={option} className="font-mono text-[12px]">
                {option}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      );
    case "boolean":
      return (
        <Switch
          id={id}
          size="sm"
          checked={value === true}
          disabled={disabled}
          aria-label={field.label}
          onCheckedChange={(checked) => onChange(checked)}
        />
      );
    case "integer":
    case "ratio":
      return (
        <NumberControl
          id={id}
          label={field.label}
          value={typeof value === "number" ? value : undefined}
          min={kind.type === "integer" ? kind.min : 0}
          max={kind.type === "integer" ? kind.max : 1}
          step={kind.type === "integer" ? 1 : 0.05}
          disabled={disabled}
          onChange={onChange}
        />
      );
    case "text":
      return kind.multiline ? (
        <Textarea
          id={id}
          aria-label={field.label}
          value={typeof value === "string" ? value : ""}
          maxLength={kind.maxLength}
          rows={3}
          disabled={disabled}
          className="min-h-20 text-[12.5px]"
          onChange={(event) => onChange(event.target.value)}
        />
      ) : (
        <Input
          id={id}
          aria-label={field.label}
          value={typeof value === "string" ? value : ""}
          maxLength={kind.maxLength}
          placeholder="inherit"
          spellCheck={false}
          disabled={disabled}
          className="h-7 w-48 font-mono text-[12px]"
          onChange={(event) => onChange(event.target.value)}
        />
      );
    case "globs":
      return <GlobsControl id={id} label={field.label} value={value} disabled={disabled} onChange={onChange} />;
    case "choices":
      return (
        <ChoicesControl
          id={id}
          label={field.label}
          options={kind.options}
          value={value}
          disabled={disabled}
          onChange={onChange}
        />
      );
  }
}

/** `auto`, or a pick of the options in their own order. Clearing the last pick goes back to `auto`. */
function ChoicesControl({
  id,
  label,
  options,
  value,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  options: readonly string[];
  value: unknown;
  disabled: boolean;
  onChange: (value: unknown) => void;
}) {
  const picked = Array.isArray(value) ? options.filter((option) => value.includes(option)) : [];
  const toggle = (option: string, on: boolean) => {
    const next = options.filter((o) => (o === option ? on : picked.includes(o)));
    onChange(next.length > 0 ? next : "auto");
  };
  const item = "font-mono text-[12px]";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        id={id}
        aria-label={`${label}: ${picked.join(", ") || "auto"}`}
        disabled={disabled}
        data-size="sm"
        className={cn(SELECT_TRIGGER_CLASS, "h-7 w-48 font-mono text-[12px] data-[size=sm]:h-7")}
      >
        <span className="min-w-0 truncate">{picked.join(", ") || "auto"}</span>
        <ChevronDown className="size-4 opacity-50" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <DropdownMenuCheckboxItem
          className={item}
          checked={picked.length === 0}
          onSelect={(event) => event.preventDefault()}
          onCheckedChange={() => onChange("auto")}
        >
          auto
        </DropdownMenuCheckboxItem>
        <DropdownMenuSeparator />
        {options.map((option) => (
          <DropdownMenuCheckboxItem
            key={option}
            className={item}
            checked={picked.includes(option)}
            onSelect={(event) => event.preventDefault()}
            onCheckedChange={(on) => toggle(option, on)}
          >
            {option}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Keeps the typed text while it is not a number yet, so the field never fights the keyboard. */
function NumberControl({
  id,
  label,
  value,
  min,
  max,
  step,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  value: number | undefined;
  min: number;
  max: number;
  step: number;
  disabled: boolean;
  onChange: (value: unknown) => void;
}) {
  const [text, setText] = useState(value === undefined ? "" : String(value));
  // Resync when the layer changes from outside (Revert, a pushed save) without clobbering what is being typed.
  const [synced, setSynced] = useState(value);
  if (value !== synced) {
    setSynced(value);
    if (Number(text) !== value || text.trim() === "") setText(value === undefined ? "" : String(value));
  }
  const parsed = Number(text);
  const invalid = text.trim() === "" || !Number.isFinite(parsed) || parsed < min || parsed > max;
  return (
    <Input
      id={id}
      type="number"
      inputMode="decimal"
      aria-label={label}
      aria-invalid={invalid || undefined}
      min={min}
      max={max}
      step={step}
      value={text}
      disabled={disabled}
      className="h-7 w-24 font-mono text-[12px] tabular-nums"
      onChange={(event) => {
        const next = event.target.value;
        setText(next);
        const n = Number(next);
        onChange(next.trim() !== "" && Number.isFinite(n) ? n : next);
      }}
    />
  );
}

function GlobsControl({
  id,
  label,
  value,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  value: unknown;
  disabled: boolean;
  onChange: (value: unknown) => void;
}) {
  // The draft keeps the lines exactly as typed (blank ones go when it is saved), so it is the only copy.
  return (
    <Textarea
      id={id}
      aria-label={label}
      value={Array.isArray(value) ? value.join("\n") : ""}
      rows={3}
      spellCheck={false}
      placeholder={"docs/**\nfixtures/**"}
      disabled={disabled}
      className={cn("min-h-16 font-mono text-[12px]")}
      onChange={(event) => onChange(event.target.value.split("\n"))}
    />
  );
}

/** Every effective value with its source (`.prunae.yaml` is resolved at review time, from the PR base). */
export function EffectiveConfig({ profile }: { profile: ReviewProfile }) {
  return (
    <dl className="m-0 grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1.5 text-[12px]">
      {FIELDS.map((field) => {
        const key = field.key as SettingKey;
        const source = profile.sources[key];
        return (
          <div key={key} className="contents">
            <dt className="truncate text-muted-foreground">{field.label}</dt>
            <dd className="m-0 flex min-w-0 items-center justify-end gap-1.5">
              <span className="max-w-40 truncate font-mono text-foreground tabular-nums">
                {formatSettingValue(key, profile.values[key])}
              </span>
              <SourceTag source={source} level={profile.level} />
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
