import { Check, ChevronDown } from "lucide-react";
import { useState, type ReactNode } from "react";
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SELECT_TRIGGER_CLASS } from "@/components/ui/select";
import { matchesSearch } from "@/lib/list-search";
import { cn } from "@/lib/utils";

const ACTION_VALUE = "__action__";

export interface SearchableOption {
  value: string;
  /** What the search matches, and what is shown unless `content` is given. */
  label: string;
  content?: ReactNode;
  disabled?: boolean;
  className?: string;
}

export interface SearchableSelectProps {
  value: string | undefined;
  onValueChange: (value: string) => void;
  options: readonly SearchableOption[];
  /** Placeholder and accessible name of the search field, e.g. "Search models…". */
  searchLabel: string;
  emptyText: string;
  placeholder?: string;
  /** Replaces the selected option inside the trigger. */
  children?: ReactNode;
  /** Shown before the value inside the trigger. */
  icon?: ReactNode;
  /** An entry kept below the options whatever the search is. */
  action?: { content: ReactNode; onSelect: () => void };
  disabled?: boolean;
  id?: string;
  size?: "sm" | "default";
  className?: string;
  contentClassName?: string;
  "aria-label"?: string;
}

/** A `Select` with a search field, for lists that grow with the organization. Short fixed lists keep `Select`. */
export function SearchableSelect({
  value,
  onValueChange,
  options,
  searchLabel,
  emptyText,
  placeholder,
  children,
  icon,
  action,
  disabled = false,
  id,
  size = "default",
  className,
  contentClassName,
  "aria-label": ariaLabel,
}: SearchableSelectProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const selected = options.find((option) => option.value === value);

  const visible = options.filter((option) => matchesSearch(option.label, search));
  const changeOpen = (next: boolean) => {
    if (next) setSearch("");
    setOpen(next);
  };

  return (
    // Modal, as Radix Select is: it also keeps the list scrollable inside a dialog's scroll lock.
    <Popover modal open={open} onOpenChange={changeOpen}>
      <PopoverTrigger
        type="button"
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role, jsx-a11y/role-has-required-aria-props -- Radix sets aria-expanded and aria-controls
        role="combobox"
        disabled={disabled}
        id={id}
        aria-label={ariaLabel}
        data-slot="select-trigger"
        data-size={size}
        {...(selected ? {} : { "data-placeholder": "" })}
        className={cn(SELECT_TRIGGER_CLASS, className)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          changeOpen(true);
        }}
      >
        {icon}
        <span data-slot="select-value">{children ?? selected?.content ?? selected?.label ?? placeholder}</span>
        <ChevronDown className="size-4 opacity-50" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        collisionPadding={8}
        className={cn(
          "w-[max(var(--radix-popover-trigger-width),16rem)] max-w-(--radix-popover-content-available-width) p-0",
          contentClassName,
        )}
      >
        {/* Filtered here, not by cmdk: it ranks matches, and these lists must keep their order. */}
        <Command label={searchLabel} defaultValue={value ?? ""} shouldFilter={false}>
          <CommandInput
            placeholder={searchLabel}
            value={search}
            onValueChange={setSearch}
            className="text-base md:text-[12.5px]"
          />
          <CommandList
            label={searchLabel}
            // The fallback bounds the list before the popover is measured, when cmdk scrolls to the current value.
            className="max-h-[min(20rem,calc(var(--radix-popover-content-available-height,20rem)-2.5rem))]"
          >
            {visible.length === 0 ? (
              <output className="block py-5 text-center text-[12.5px] text-muted-foreground">{emptyText}</output>
            ) : null}
            <CommandGroup>
              {visible.map((option) => (
                <CommandItem
                  key={option.value}
                  value={option.value}
                  disabled={option.disabled ?? false}
                  aria-checked={option.value === value}
                  className={cn("pr-8", option.className)}
                  onSelect={() => {
                    setOpen(false);
                    if (option.value !== value) onValueChange(option.value);
                  }}
                >
                  {option.content ?? <span className="min-w-0 wrap-anywhere">{option.label}</span>}
                  {option.value === value ? (
                    <Check className="absolute right-2 size-4 text-current" aria-hidden="true" />
                  ) : null}
                </CommandItem>
              ))}
            </CommandGroup>
            {action ? (
              <>
                <CommandSeparator alwaysRender />
                <CommandGroup>
                  <CommandItem
                    value={ACTION_VALUE}
                    className="text-[12px] text-muted-foreground"
                    onSelect={() => {
                      setOpen(false);
                      action.onSelect();
                    }}
                  >
                    {action.content}
                  </CommandItem>
                </CommandGroup>
              </>
            ) : null}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
