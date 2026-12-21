import { useState } from "react";

/** Below this a list is read at a glance and a search field is only noise. */
const SEARCHABLE_FROM = 6;

/** Every word of the search must appear in the text, in any order: "claude 5.5" finds `claude-sonnet-5.5`. */
export function matchesSearch(text: string, search: string): boolean {
  const haystack = text.toLowerCase();
  return search
    .toLowerCase()
    .split(/\s+/)
    .every((word) => haystack.includes(word));
}

/** Search state of a list rendered on the page: `visible` is what matches, `searchable` whether to offer the field. */
export function useListSearch<T>(items: readonly T[], textOf: (item: T) => string) {
  const [query, setQuery] = useState("");
  const searchable = items.length >= SEARCHABLE_FROM;
  const searching = searchable && query.trim() !== "";
  const visible = searching ? items.filter((item) => matchesSearch(textOf(item), query)) : items;
  return { query, setQuery, searchable, searching, visible };
}
