// The API returns at most about 1,000 rows per request (PostgREST max rows). A report that must be complete (the
// journal, a ledger, the Tally file) reads page after page until a short page comes back.

export type PageResult<T> = { data: T[] | null; error: { message: string } | null };

/** Calls `page(from, to)` (inclusive row range, like supabase `.range`) until a page has fewer than `size` rows. */
export async function fetchAll<T>(page: (from: number, to: number) => PromiseLike<PageResult<T>>, size = 1000): Promise<PageResult<T>> {
  const all: T[] = [];
  for (let from = 0; ; from += size) {
    const { data, error } = await page(from, from + size - 1);
    if (error) return { data: null, error };
    const rows = data ?? [];
    all.push(...rows);
    if (rows.length < size) return { data: all, error: null };
  }
}
