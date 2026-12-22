interface Message {
  _id: string;
  createdAt: number;
  role: string;
  status: string;
  text: string;
}

/** Read newest first through the answer timestamp. The index does not guarantee ID order within a timestamp. */
export function recentHistory<T extends Message>(
  answer: T,
  limit: number,
  read: (before: number | null, size: number) => T[],
  question: T | null = null,
): { trigger: T | null; history: T[] } {
  const history: T[] = [];
  let trigger = question;
  let before: number | null = question?.createdAt ?? null;
  const pageSize = limit + 4;
  let size = pageSize;
  // Count rereads too. Never infer a question from a partial timestamp group.
  let remaining = 1024;
  while (remaining > 0 && (!trigger || history.length < limit)) {
    size = Math.min(size, remaining);
    const page = read(before, size);
    remaining -= page.length;
    const lastPage = page.length < size;
    // Defer the oldest timestamp until we have every row in its tie group.
    const boundary = lastPage ? null : page[page.length - 1]!.createdAt;
    if (!lastPage && page[0]!.createdAt === boundary) {
      if (remaining <= size) break;
      size *= 2;
      continue;
    }
    page.sort((a, b) => b.createdAt - a.createdAt || (a._id < b._id ? 1 : -1));
    for (const row of page) {
      if (row.createdAt === boundary) break;
      before = row.createdAt;
      if (row._id === answer._id) continue;
      if (!trigger && row.role === "user") trigger = row;
      else if (history.length < limit && row.status === "done" && row.text.trim()) history.push(row);
    }
    if (lastPage) break;
    size = pageSize;
  }
  return { trigger, history: history.reverse() };
}
