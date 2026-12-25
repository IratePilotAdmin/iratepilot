import "server-only";

import { unstable_cache } from "next/cache";

// The Next data cache retains completed responses across requests. Coalesce overlapping
// requests in this worker as well, including the first request for a cache key.
export function cacheRatehawkGuestRequest<Input, Result>(
  scope: string,
  revalidateSeconds: number,
  load: (input: Input) => Promise<Result>,
) {
  type PendingRequest = { result: Promise<Result>; refresh?: Promise<Result> };
  const pending = new Map<string, PendingRequest>();
  const cached = unstable_cache((input: Input) => {
    const request = pending.get(JSON.stringify(input));
    if (!request) return load(input);
    return request.refresh ??= load(input);
  }, [scope], { revalidate: revalidateSeconds });

  return (input: Input): Promise<Result> => {
    const key = JSON.stringify(input);
    const existing = pending.get(key);
    if (existing) return existing.result;
    // The cache can return an expired value while starting its refresh in the same
    // invocation. Await that supplier request instead of returning the expired value.
    const request: PendingRequest = {
      result: Promise.resolve().then(async () => {
        const value = await cached(input);
        return request.refresh ?? value;
      }).finally(() => pending.delete(key)),
    };
    pending.set(key, request);
    return request.result;
  };
}
