import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  classifyRatehawkCertificationFailure,
  RatehawkCertificationRunnerError,
  runRatehawkCertificationScenario,
} from "../services/hotel-suppliers/ratehawk-certification-runner.server";
import { InventorySupplierResponseError } from "../services/hotel-suppliers/inventory-response.server";
import { InventorySandboxTransportError } from "../services/hotel-suppliers/inventory-sandbox-transport.server";
import { RatehawkBookingResponseError } from "../services/hotel-suppliers/ratehawk-booking-response.server";

const environment = {
  HOTEL_INVENTORY_RATEHAWK_SANDBOX_ENABLED: "true",
  HOTEL_INVENTORY_RATEHAWK_KEY_ID: "partner-id",
  HOTEL_INVENTORY_RATEHAWK_API_KEY: "ratehawk-api-key",
};

function jsonResponse(value: unknown) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function createFetcher(finalStatus: "ok" | "error", options?: {
  finalError?: string;
  priceChanged?: boolean;
  cancellationErrors?: string[];
  finishStatus?: number;
}) {
  let partnerOrderId = "";
  const cancellationErrors = [...(options?.cancellationErrors ?? [])];
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (url.endsWith("/search/hp/")) {
      return jsonResponse({
        status: "ok",
        data: { hotels: [{ rates: [{ book_hash: "search-rate-hash" }] }] },
      });
    }
    if (url.endsWith("/hotel/prebook/")) {
      return jsonResponse({
        status: "ok",
        data: {
          changes: { price_changed: options?.priceChanged ?? false },
          hotels: [{ rates: [{ book_hash: "booking-rate-hash" }] }],
        },
      });
    }
    if (url.endsWith("/booking/form/")) {
      partnerOrderId = String(body.partner_order_id);
      return jsonResponse({
        status: "ok",
        data: {
          order_id: 123,
          partner_order_id: partnerOrderId,
          payment_types: [{ type: "deposit", amount: "100.00", currency_code: "USD" }],
        },
      });
    }
    if (url.endsWith("/booking/finish/")) {
      return new Response(JSON.stringify({
        status: options?.finishStatus && options.finishStatus >= 500 ? "error" : "ok",
        ...(options?.finishStatus && options.finishStatus >= 500 ? { error: "unknown" } : {}),
      }), {
        status: options?.finishStatus ?? 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/booking/finish/status/")) {
      return finalStatus === "ok"
        ? jsonResponse({ status: "ok", data: { partner_order_id: partnerOrderId } })
        : jsonResponse({
          status: "error",
          error: options?.finalError ?? "soldout",
          data: { partner_order_id: partnerOrderId },
        });
    }
    if (url.endsWith("/order/cancel/")) {
      const cancellationError = cancellationErrors.shift();
      if (cancellationError) {
        return jsonResponse({ status: "error", error: cancellationError });
      }
      return jsonResponse({
        status: "ok",
        data: { amount_payable: { amount: "0.00", currency_code: "USD" } },
      });
    }
    throw new Error(`Unexpected RateHawk endpoint: ${url}`);
  });
}

describe("RateHawk certification runner", () => {
  it("returns only allowlisted, non-secret diagnostic fields", () => {
    expect(classifyRatehawkCertificationFailure(
      new RatehawkCertificationRunnerError("unexpected_outcome"),
    )).toEqual({ code: "runner_unexpected_outcome", status: null });
    expect(classifyRatehawkCertificationFailure(
      new RatehawkCertificationRunnerError("unexpected_outcome", {
        status: "failed",
        error: "incorrect_children_data",
        attempts: 2,
      }),
    )).toEqual({
      code: "runner_unexpected_outcome",
      status: null,
      outcomeStatus: "failed",
      outcomeError: "incorrect_children_data",
      attempts: 2,
    });
    expect(classifyRatehawkCertificationFailure(
      new RatehawkCertificationRunnerError("unexpected_outcome", {
        status: "failed",
        error: "credential_like_token_123",
        attempts: 1,
      }),
    ).outcomeError).toBe("unrecognized");
    expect(classifyRatehawkCertificationFailure(
      new InventorySandboxTransportError("ratehawk", "timeout"),
    )).toEqual({ code: "transport_timeout", status: null });
    expect(classifyRatehawkCertificationFailure(
      new InventorySupplierResponseError("ratehawk", "supplier_error", 429),
    )).toEqual({ code: "supplier_supplier_error", status: 429 });
    expect(classifyRatehawkCertificationFailure(
      new RatehawkBookingResponseError("booking_failed", "order_not_found"),
    )).toEqual({
      code: "booking_booking_failed",
      status: null,
      outcomeError: "order_not_found",
    });
    expect(classifyRatehawkCertificationFailure(new Error("secret details")))
      .toEqual({ code: "unknown_error", status: null });
  });

  it("retries documented transient cancellation synchronization errors", async () => {
    const sleep = vi.fn(async (_milliseconds: number) => { void _milliseconds; });
    const fetcher = createFetcher("ok", {
      cancellationErrors: ["order_not_found", "lock"],
    });

    await expect(runRatehawkCertificationScenario({
      environment,
      scenarioId: "children",
      fetcher,
      now: new Date("2026-10-27T12:00:00.000Z"),
      sleep,
    })).resolves.toMatchObject({ finalStatus: "confirmed", cancelled: true });

    expect(sleep.mock.calls).toEqual([[30_000], [3_000], [3_000]]);
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith("/order/cancel/")))
      .toHaveLength(3);
  });

  it("runs the child scenario and cancels a confirmed sandbox reservation", async () => {
    const fetcher = createFetcher("ok");

    const result = await runRatehawkCertificationScenario({
      environment,
      scenarioId: "children",
      fetcher,
      now: new Date("2026-10-27T12:00:00.000Z"),
      sleep: async () => {},
    });

    expect(result).toMatchObject({
      scenario: "children",
      finalStatus: "confirmed",
      cancelled: true,
      cancellationAmount: "0.00",
      cancellationCurrency: "USD",
      bookingFormAttempts: 1,
      statusAttempts: 1,
    });
    expect(result.partnerOrderId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(fetcher).toHaveBeenCalledTimes(6);

    const hotelpage = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    expect(hotelpage).toMatchObject({
      checkin: "2026-11-26",
      checkout: "2026-11-28",
      residency: "mc",
      hid: 10004834,
      guests: [{ adults: 2, children: [0, 17] }],
    });
    const bookingForm = JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body));
    expect(bookingForm.user_ip).toBe("203.0.113.10");
    const finish = JSON.parse(String(fetcher.mock.calls[3]?.[1]?.body));
    expect(finish.rooms[0].guests).toHaveLength(4);
    expect(finish.rooms[0].guests).toEqual([
      { first_name: "AdultOne", last_name: "Ratehawk" },
      { first_name: "AdultTwo", last_name: "Ratehawk" },
      { first_name: "ChildZero", last_name: "Ratehawk", is_child: true, age: 0 },
      { first_name: "ChildSeventeen", last_name: "Ratehawk", is_child: true, age: 17 },
    ]);
  });

  it("uses a stable supplier order ID for overlapping retries of one operation", async () => {
    const firstFetcher = createFetcher("ok");
    const secondFetcher = createFetcher("ok");
    const first = await runRatehawkCertificationScenario({
      environment,
      scenarioId: "citizenship",
      operationId: "pi_test_retry_safe",
      fetcher: firstFetcher,
      now: new Date("2026-10-27T12:00:00.000Z"),
      sleep: async () => {},
    });
    const second = await runRatehawkCertificationScenario({
      environment,
      scenarioId: "citizenship",
      operationId: "pi_test_retry_safe",
      fetcher: secondFetcher,
      now: new Date("2026-10-27T12:00:00.000Z"),
      sleep: async () => {},
    });

    expect(first.partnerOrderId).toBe(second.partnerOrderId);
    expect(first.partnerOrderId).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it("books the guest’s prebooked rate and preserves the named guests in both rooms", async () => {
    const fetcher = createFetcher("ok", { finishStatus: 503 });
    const adult = { firstName: "Test", lastName: "Adult" };
    const child = { firstName: "Test", lastName: "Child", isChild: true };
    const rooms = [
      { guests: [adult, adult, { ...child, age: 0 }] },
      { guests: [adult, adult, { ...child, age: 17 }] },
    ];
    await expect(runRatehawkCertificationScenario({
      environment, scenarioId: "multiroom", operationId: "pi_test_guest_review", fetcher,
      guestBooking: { prebookHash: "p-guest-selected", userIp: "203.0.113.10", amountCents: 10_000, rooms },
    })).resolves.toMatchObject({ finalStatus: "confirmed", cancelled: false });
    expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/api/b2b/v3/hotel/order/booking/form/",
      "/api/b2b/v3/hotel/order/booking/finish/",
      "/api/b2b/v3/hotel/order/booking/finish/status/",
    ]);
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toMatchObject({ book_hash: "p-guest-selected" });
    expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body)).rooms).toEqual([
      { guests: [
        { first_name: "Test", last_name: "Adult" }, { first_name: "Test", last_name: "Adult" },
        { first_name: "Test", last_name: "Child", is_child: true, age: 0 },
      ] },
      { guests: [
        { first_name: "Test", last_name: "Adult" }, { first_name: "Test", last_name: "Adult" },
        { first_name: "Test", last_name: "Child", is_child: true, age: 17 },
      ] },
    ]);
  });

  it("does not submit Booking Finish if the supplier deposit differs from the accepted guest price", async () => {
    const fetcher = createFetcher("ok");
    await expect(runRatehawkCertificationScenario({
      environment, scenarioId: "multiroom", operationId: "pi_test_changed", fetcher,
      guestBooking: { prebookHash: "p-guest-selected", userIp: "203.0.113.10", amountCents: 10_100, rooms: [] },
    })).rejects.toMatchObject({ code: "invalid_response" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("records and cancels an allocated order when a later supplier step fails", async () => {
    const allocated = vi.fn(async () => {});
    const baseFetcher = createFetcher("ok");
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/booking/finish/status/")) {
        throw new InventorySupplierResponseError("ratehawk", "supplier_error", 400);
      }
      return baseFetcher(input, init);
    });

    await expect(runRatehawkCertificationScenario({
      environment,
      scenarioId: "citizenship",
      operationId: "pi_test_partial_failure",
      onPartnerOrderId: allocated,
      fetcher,
      now: new Date("2026-10-27T12:00:00.000Z"),
      sleep: async () => {},
    })).rejects.toMatchObject({
      name: "RatehawkCertificationPartialFailure",
      cancelled: true,
    });

    expect(allocated).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls.some(([url]) => String(url).endsWith("/order/cancel/")))
      .toBe(true);
  });

  it("preserves the documented async suffix and does not cancel a failed booking", async () => {
    const fetcher = createFetcher("error");

    const result = await runRatehawkCertificationScenario({
      environment,
      scenarioId: "unknown_soldout",
      fetcher,
      now: new Date("2026-10-27T12:00:00.000Z"),
      sleep: async () => {},
    });

    expect(result).toMatchObject({
      scenario: "unknown_soldout",
      finalStatus: "failed",
      finalError: "soldout",
      cancelled: false,
    });
    expect(result.partnerOrderId).toMatch(/_unknown_soldout$/);
    expect(fetcher).toHaveBeenCalledTimes(5);
    expect(fetcher.mock.calls.some(([url]) => String(url).endsWith("/order/cancel/"))).toBe(false);
  });

  it.each(["unknown_success", "citizenship"] as const)("polls %s after Booking Finish returns HTTP 5xx", async (scenarioId) => {
    const fetcher = createFetcher("ok", { finishStatus: 503 });

    await expect(runRatehawkCertificationScenario({
      environment,
      scenarioId,
      fetcher,
      now: new Date("2026-10-27T12:00:00.000Z"),
      sleep: async () => {},
    })).resolves.toMatchObject({
      scenario: scenarioId,
      finalStatus: "confirmed",
      cancelled: true,
    });

    expect(fetcher.mock.calls.some(([url]) => String(url).endsWith("/booking/finish/status/")))
      .toBe(true);
    expect(fetcher.mock.calls.some(([url]) => String(url).endsWith("/order/cancel/")))
      .toBe(true);
  });

  it("requires the documented price increase to be present", async () => {
    await expect(runRatehawkCertificationScenario({
      environment,
      scenarioId: "price_change",
      fetcher: createFetcher("ok", { priceChanged: false }),
      now: new Date("2026-10-27T12:00:00.000Z"),
      sleep: async () => {},
    })).rejects.toMatchObject({ code: "unexpected_outcome" });

    await expect(runRatehawkCertificationScenario({
      environment,
      scenarioId: "price_change",
      fetcher: createFetcher("ok", { priceChanged: true }),
      now: new Date("2026-10-27T12:00:00.000Z"),
      sleep: async () => {},
    })).resolves.toMatchObject({ finalStatus: "confirmed", cancelled: true });
  });

  it("rejects an asynchronous result that does not match its certification case", async () => {
    await expect(runRatehawkCertificationScenario({
      environment,
      scenarioId: "unknown_book_limit",
      fetcher: createFetcher("error", { finalError: "soldout" }),
      now: new Date("2026-10-27T12:00:00.000Z"),
      sleep: async () => {},
    })).rejects.toMatchObject({ code: "unexpected_outcome" });
  });

  it("limits status polling to the workflow's remaining execution budget", async () => {
    let currentTime = 0;
    const baseFetcher = createFetcher("ok");
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (!url.endsWith("/booking/finish/status/") && currentTime < 100_000) {
        currentTime += 25_000;
      }
      if (url.endsWith("/booking/finish/status/")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return jsonResponse({
          status: "processing",
          data: { partner_order_id: body.partner_order_id },
        });
      }
      return baseFetcher(input, init);
    });

    await expect(runRatehawkCertificationScenario({
      environment,
      scenarioId: "children",
      fetcher,
      now: new Date("2026-10-27T12:00:00.000Z"),
      executionNow: () => currentTime,
      sleep: async (milliseconds) => {
        currentTime += milliseconds;
      },
    })).rejects.toMatchObject({
      code: "unexpected_outcome",
      outcome: { status: "timed_out", attempts: 28 },
    });

    expect(currentTime).toBe(235_000);
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith("/booking/finish/status/")))
      .toHaveLength(28);
  });
});
