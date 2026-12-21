import { Search } from "lucide-react";
import { cn } from "@/lib/utils";

export interface ListSearchProps {
  value: string;
  onChange: (value: string) => void;
  /** Placeholder and accessible name, e.g. "Search repositories". */
  label: string;
  className?: string;
}

/** The search field above a list; pair it with `useListSearch`. */
export function ListSearch({ value, onChange, label, className }: ListSearchProps) {
  return (
    <label
      className={cn(
        "flex h-8 min-w-0 items-center gap-2 rounded-md border border-border bg-background px-2.5 text-muted-foreground focus-within:ring-2 focus-within:ring-ring/50",
        className,
      )}
    >
      <Search className="size-3.5 shrink-0" aria-hidden="true" />
      <input
        type="search"
        aria-label={label}
        placeholder={label}
        value={value}
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          // Enter must not submit a surrounding form.
          if (event.key === "Enter") event.preventDefault();
          if (event.key === "Escape") onChange("");
        }}
        className="h-full min-w-0 flex-1 bg-transparent text-base text-foreground outline-none placeholder:text-muted-foreground md:text-[12.5px]"
      />
    </label>
  );
}
