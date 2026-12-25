import "server-only";

import { unstable_cache } from "next/cache";

// The Next data cache retains completed responses across requests. Coalesce overlapping
// requests in this worker as well, including the first request for a cache key.
export function cacheRatehawkGuestRequest<Input, Result>(
  scope: string,
  revalidateSeconds: number,
  load: (input: Input) => Promise<Result>,
) {
  const cached = unstable_cache(load, [scope], { revalidate: revalidateSeconds });
  const pending = new Map<string, Promise<Result>>();

  return (input: Input): Promise<Result> => {
    const key = JSON.stringify(input);
    const existing = pending.get(key);
    if (existing) return existing;
    const request = cached(input).finally(() => pending.delete(key));
    pending.set(key, request);
    return request;
  };
}
