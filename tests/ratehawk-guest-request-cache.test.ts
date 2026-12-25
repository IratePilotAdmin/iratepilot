import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const transport = vi.hoisted(() => vi.fn());
const cacheState = vi.hoisted(() => ({ refreshNext: false }));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({
  unstable_cache: (load: (...args: unknown[]) => Promise<unknown>) => {
    const values = new Map<string, unknown>();
    return async (...args: unknown[]) => {
      const key = JSON.stringify(args);
      if (values.has(key) && cacheState.refreshNext) {
        cacheState.refreshNext = false;
        const stale = values.get(key);
        void load(...args).then((value) => values.set(key, value));
        return stale;
      }
      if (values.has(key)) return values.get(key);
      const value = await load(...args);
      values.set(key, value);
      return value;
    };
  },
}));
vi.mock("../services/hotel-suppliers/inventory-sandbox-transport.server", () => ({
  executeInventorySandboxRequest: transport,
}));

import { loadRatehawkGuestRates, prebookRatehawkGuestRate } from "../services/hotel-suppliers/ratehawk-guest-rates.server";

const occupancy = { residency: "uz" as const, rooms: [{ adults: 2, children: [] }] };
const stay = { checkIn: "2027-02-10", checkOut: "2027-02-12", guests: 2, childAges: [] };
const hotelResponse = { status: "ok", data: { hotels: [{ hid: 10004834, rates: [{ book_hash: "rate-test" }] }] } };
const prebookResponse = {
  status: "ok",
  data: { hotels: [{ rates: [{ book_hash: "p-test", payment_options: { payment_types: [
    { type: "deposit", show_amount: "800.00", show_currency_code: "USD" },
  ] } }] }] },
};

beforeEach(() => {
  transport.mockReset();
  cacheState.refreshNext = false;
  vi.stubEnv("VERCEL_ENV", "preview");
  vi.stubEnv("RATEHAWK_CERTIFICATION_REVIEW_EMAILS", "test@example.com");
  vi.stubEnv("ENABLE_RATEHAWK_CERTIFICATION_REVIEW", "true");
  vi.stubEnv("HOTEL_INVENTORY_RATEHAWK_SANDBOX_ENABLED", "true");
  vi.stubEnv("HOTEL_INVENTORY_RATEHAWK_KEY_ID", "sandbox-key");
  vi.stubEnv("HOTEL_INVENTORY_RATEHAWK_API_KEY", "sandbox-secret");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_dummy");
  vi.stubEnv("NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY", "pk_test_dummy");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("RateHawk guest supplier request reuse", () => {
  it("coalesces simultaneous hotel opens and reuses availability across renders of the same stay", async () => {
    transport.mockResolvedValue(hotelResponse);
    const open = () => loadRatehawkGuestRates(10004834, stay, occupancy, "hotelpage-reviewer");
    const [first, second] = await Promise.all([open(), open()]);
    const repeat = await open();
    expect(first?.lookupId).toBeTruthy();
    expect([second?.lookupId, repeat?.lookupId]).toEqual([first?.lookupId, first?.lookupId]);
    expect(transport).toHaveBeenCalledTimes(1);
    await loadRatehawkGuestRates(10004834, { ...stay, checkOut: "2027-02-13" }, occupancy, "hotelpage-reviewer");
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("reuses concurrent and repeated prebook results without extending their supplier expiry", async () => {
    vi.useFakeTimers();
    const started = new Date("2026-12-25T20:00:00Z");
    vi.setSystemTime(started);
    transport.mockResolvedValue(prebookResponse);
    const prebook = () => prebookRatehawkGuestRate("rate-test", "prebook-reviewer", "hotel-lookup");
    const [first, second] = await Promise.all([prebook(), prebook()]);
    vi.setSystemTime(started.getTime() + 39 * 60_000);
    expect(await prebook()).toEqual(second);
    expect(first.expiresAt).toBe(started.getTime() + 40 * 60_000);
    expect(transport).toHaveBeenCalledTimes(1);
    vi.setSystemTime(first.expiresAt);
    await expect(prebook()).rejects.toThrow("expired");
  });

  it("waits for the hotel-page refresh when Next returns a stale result after expiration", async () => {
    vi.useFakeTimers();
    const started = new Date("2026-12-25T20:00:00Z");
    vi.setSystemTime(started);
    transport.mockResolvedValueOnce(hotelResponse);
    const open = () => loadRatehawkGuestRates(10004834, stay, occupancy, "hotelpage-refresh-reviewer");
    const first = await open();

    vi.setSystemTime(started.getTime() + 15 * 60_000);
    cacheState.refreshNext = true;
    transport.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return hotelResponse;
    });
    const firstReopen = open();
    const secondReopen = open();
    await vi.advanceTimersByTimeAsync(150);
    const [refreshed, sameRefresh] = await Promise.all([firstReopen, secondReopen]);
    expect(refreshed?.lookupId).toBeTruthy();
    expect(refreshed?.lookupId).not.toBe(first?.lookupId);
    expect(sameRefresh?.lookupId).toBe(refreshed?.lookupId);
    expect(transport).toHaveBeenCalledTimes(2);
  });
});
