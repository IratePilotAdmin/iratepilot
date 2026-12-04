import "server-only";

import { createHash, randomUUID } from "node:crypto";

import type { InventoryJsonValue } from "./inventory-response.server";
import {
  InventorySupplierResponseError,
} from "./inventory-response.server";
import {
  buildRatehawkSandboxBookingCancelRequest,
  buildRatehawkSandboxBookingFinishRequest,
  buildRatehawkSandboxBookingFormRequest,
  buildRatehawkSandboxBookingStatusRequest,
  buildRatehawkSandboxHotelpageRequest,
  buildRatehawkSandboxHotelContentRequest,
  buildRatehawkSandboxHotelPrebookRequest,
  type RatehawkSandboxGuest,
} from "./inventory-sandbox-request.server";
import {
  executeInventorySandboxRequest,
  InventorySandboxTransportError,
  type InventorySandboxFetch,
} from "./inventory-sandbox-transport.server";
import {
  createRatehawkBookingFormWithRetry,
  pollRatehawkBookingUntilFinal,
} from "./ratehawk-booking-workflow.server";
import {
  parseRatehawkCancellationResponse,
  RatehawkBookingResponseError,
} from "./ratehawk-booking-response.server";

export const ratehawkCertificationScenarioIds = [
  "children",
  "citizenship",
  "multiroom",
  "price_change",
  "unknown_success",
  "unknown_soldout",
  "unknown_book_limit",
] as const;

export type RatehawkCertificationScenarioId = typeof ratehawkCertificationScenarioIds[number];

type Scenario = {
  id: RatehawkCertificationScenarioId;
  hotelId: number;
  residency: string;
  searchGuests: readonly { adults: number; children: readonly number[] }[];
  rooms: readonly { guests: readonly RatehawkSandboxGuest[] }[];
  priceIncreasePercent?: number;
  orderSuffix?: "unknown_success" | "unknown_soldout" | "unknown_book_limit";
};

export type RatehawkCertificationScenarioResult = {
  scenario: RatehawkCertificationScenarioId;
  hotelId: number;
  checkIn: string;
  checkOut: string;
  residency: string;
  roomCount: number;
  priceChanged: boolean;
  partnerOrderId: string;
  finalStatus: "confirmed" | "failed" | "timed_out";
  finalError: string | null;
  bookingFormAttempts: number;
  statusAttempts: number;
  cancelled: boolean;
  cancellationAmount: string | null;
  cancellationCurrency: string | null;
  evidence: RatehawkCertificationEvidence;
};

export type RatehawkCertificationEvidenceStep = {
  step: string;
  endpoint: string;
  requestSummary: string;
  responseSummary: string;
};

export type RatehawkCertificationRateEvidence = {
  roomName: string | null;
  meal: string | null;
  dailyPrices: string[];
  paymentType: string | null;
  paymentAmount: string | null;
  paymentCurrency: string | null;
  freeCancellationBefore: string | null;
  cancellationPolicyCount: number;
  taxCount: number;
};

export type RatehawkCertificationEvidence = {
  propertyName: string;
  rate: RatehawkCertificationRateEvidence;
  steps: RatehawkCertificationEvidenceStep[];
  safetyNote: string;
};

export class RatehawkCertificationRunnerError extends Error {
  constructor(readonly code:
    | "credentials_not_ready"
    | "execution_budget_exhausted"
    | "invalid_response"
    | "conrad_rate_unavailable"
    | "booking_form_failed"
    | "unexpected_outcome",
  readonly outcome?: {
    status: "confirmed" | "failed" | "timed_out";
    error: string | null;
    attempts: number;
  }) {
    super(`RateHawk certification run failed (${code}).`);
    this.name = "RatehawkCertificationRunnerError";
  }
}

export class RatehawkCertificationPartialFailure extends Error {
  readonly code?: RatehawkCertificationRunnerError["code"];
  readonly outcome?: RatehawkCertificationRunnerError["outcome"];

  constructor(
    readonly partnerOrderId: string,
    readonly cancelled: boolean,
    readonly originalError: unknown,
  ) {
    super("RateHawk certification failed after a supplier order was allocated.");
    this.name = "RatehawkCertificationPartialFailure";
    if (originalError instanceof RatehawkCertificationRunnerError) {
      this.code = originalError.code;
      this.outcome = originalError.outcome;
    }
  }
}

export type RatehawkCertificationFailure = {
  code: string;
  status: number | null;
  outcomeStatus?: "confirmed" | "failed" | "timed_out";
  outcomeError?: string | null;
  attempts?: number;
};

const safeOutcomeErrors = new Set([
  "arrival_date_differs_from_checkin_date",
  "book_hash_not_found",
  "book_limit",
  "booking_form_expired",
  "card_type_not_supported",
  "chosen_payment_type_was_not_available_on_booking_form",
  "credit_card_required",
  "double_booking_finish",
  "email",
  "incorrect_children_data",
  "incorrect_chosen_payment_type",
  "incorrect_guests_number",
  "incorrect_init_uuid_format",
  "incorrect_pay_uuid_format",
  "incorrect_rooms_number",
  "insufficient_b2b_balance",
  "invalid_upsell_attributes",
  "invalid_upsell_uid",
  "lock",
  "no_pricing_data",
  "not_enough_credit_card_data",
  "order_not_cancellable",
  "order_not_found",
  "rate_not_found",
  "return_path_required",
  "sandbox_restriction",
  "soldout",
  "supplier_data_required",
  "timeout",
  "unauthorized_group_booking",
  "unknown",
]);

function safeOutcomeError(value: string | null) {
  if (value === null) return null;
  return safeOutcomeErrors.has(value) ? value : "unrecognized";
}

export function classifyRatehawkCertificationFailure(
  error: unknown,
): RatehawkCertificationFailure {
  if (error instanceof RatehawkCertificationPartialFailure) {
    return classifyRatehawkCertificationFailure(error.originalError);
  }
  if (error instanceof RatehawkCertificationRunnerError) {
    return {
      code: `runner_${error.code}`,
      status: null,
      ...(error.outcome ? {
        outcomeStatus: error.outcome.status,
        outcomeError: safeOutcomeError(error.outcome.error),
        attempts: error.outcome.attempts,
      } : {}),
    };
  }
  if (error instanceof InventorySandboxTransportError) {
    return { code: `transport_${error.code}`, status: null };
  }
  if (error instanceof InventorySupplierResponseError) {
    return {
      code: `supplier_${error.code}`,
      status: error.status && error.status >= 100 && error.status <= 599
        ? error.status
        : null,
    };
  }
  if (error instanceof RatehawkBookingResponseError) {
    return {
      code: `booking_${error.code}`,
      status: null,
      ...(error.supplierError ? { outcomeError: safeOutcomeError(error.supplierError) } : {}),
    };
  }
  return { code: "unknown_error", status: null };
}

const scenarios: Record<RatehawkCertificationScenarioId, Scenario> = {
  children: {
    id: "children",
    hotelId: 10004834,
    residency: "mc",
    searchGuests: [{ adults: 2, children: [0, 17] }],
    rooms: [{ guests: [
      { firstName: "AdultOne", lastName: "Ratehawk" },
      { firstName: "AdultTwo", lastName: "Ratehawk" },
      { firstName: "ChildZero", lastName: "Ratehawk", isChild: true, age: 0 },
      { firstName: "ChildSeventeen", lastName: "Ratehawk", isChild: true, age: 17 },
    ] }],
  },
  citizenship: {
    id: "citizenship",
    hotelId: 10004834,
    residency: "uz",
    searchGuests: [{ adults: 2, children: [] }],
    rooms: [{ guests: [
      { firstName: "AdultOne", lastName: "Ratehawk" },
      { firstName: "AdultTwo", lastName: "Ratehawk" },
    ] }],
  },
  multiroom: {
    id: "multiroom",
    hotelId: 10004834,
    residency: "uz",
    searchGuests: [
      { adults: 2, children: [0] },
      { adults: 2, children: [17] },
    ],
    rooms: [
      { guests: [
        { firstName: "AdultOne", lastName: "Ratehawk" },
        { firstName: "AdultTwo", lastName: "Ratehawk" },
        { firstName: "ChildZero", lastName: "Ratehawk", isChild: true, age: 0 },
      ] },
      { guests: [
        { firstName: "AdultThree", lastName: "Ratehawk" },
        { firstName: "AdultFour", lastName: "Ratehawk" },
        { firstName: "ChildSeventeen", lastName: "Ratehawk", isChild: true, age: 17 },
      ] },
    ],
  },
  price_change: {
    id: "price_change",
    hotelId: 8819557,
    residency: "us",
    searchGuests: [{ adults: 2, children: [] }],
    rooms: [{ guests: [
      { firstName: "AdultOne", lastName: "Ratehawk" },
      { firstName: "AdultTwo", lastName: "Ratehawk" },
    ] }],
    priceIncreasePercent: 10,
  },
  unknown_success: {
    id: "unknown_success",
    hotelId: 10004834,
    residency: "us",
    searchGuests: [{ adults: 2, children: [] }],
    rooms: [{ guests: [
      { firstName: "AdultOne", lastName: "Ratehawk" },
      { firstName: "AdultTwo", lastName: "Ratehawk" },
    ] }],
    orderSuffix: "unknown_success",
  },
  unknown_soldout: {
    id: "unknown_soldout",
    hotelId: 10004834,
    residency: "us",
    searchGuests: [{ adults: 2, children: [] }],
    rooms: [{ guests: [
      { firstName: "AdultOne", lastName: "Ratehawk" },
      { firstName: "AdultTwo", lastName: "Ratehawk" },
    ] }],
    orderSuffix: "unknown_soldout",
  },
  unknown_book_limit: {
    id: "unknown_book_limit",
    hotelId: 10004834,
    residency: "us",
    searchGuests: [{ adults: 2, children: [] }],
    rooms: [{ guests: [
      { firstName: "AdultOne", lastName: "Ratehawk" },
      { firstName: "AdultTwo", lastName: "Ratehawk" },
    ] }],
    orderSuffix: "unknown_book_limit",
  },
};

function objectValue(value: InventoryJsonValue | undefined) {
  return value && !Array.isArray(value) && typeof value === "object" ? value : null;
}

function firstHash(response: InventoryJsonValue, field: "book_hash") {
  const root = objectValue(response ?? undefined);
  const data = objectValue(root?.data);
  if (root?.status !== "ok" || !data || !Array.isArray(data.hotels)) {
    throw new RatehawkCertificationRunnerError("invalid_response");
  }
  for (const hotelValue of data.hotels) {
    const hotel = objectValue(hotelValue);
    if (!hotel || !Array.isArray(hotel.rates)) continue;
    for (const rateValue of hotel.rates) {
      const rate = objectValue(rateValue);
      const hash = rate?.[field];
      if (typeof hash === "string" && hash.length > 0 && hash.length <= 256) return hash;
    }
  }
  throw new RatehawkCertificationRunnerError("invalid_response");
}

function paymentType(response: InventoryJsonValue) {
  const root = objectValue(response ?? undefined);
  const data = objectValue(root?.data);
  if (root?.status !== "ok" || !data || !Array.isArray(data.payment_types)) {
    throw new RatehawkCertificationRunnerError("invalid_response");
  }
  for (const value of data.payment_types) {
    const payment = objectValue(value);
    if ((payment?.type === "deposit" || payment?.type === "hotel")
      && typeof payment.amount === "string"
      && typeof payment.currency_code === "string") {
      return {
        type: payment.type,
        amount: payment.amount,
        currencyCode: payment.currency_code,
      } as const;
    }
  }
  throw new RatehawkCertificationRunnerError("invalid_response");
}

function prebookPriceChanged(response: InventoryJsonValue) {
  const root = objectValue(response ?? undefined);
  const data = objectValue(root?.data);
  const changes = objectValue(data?.changes);
  return changes?.price_changed === true;
}

function boundedText(value: InventoryJsonValue | undefined, maximumLength = 160) {
  return typeof value === "string" && value.length > 0 && value.length <= maximumLength
    ? value
    : null;
}

function arrayValue(value: InventoryJsonValue | undefined) {
  return Array.isArray(value) ? value : [];
}

function firstRate(response: InventoryJsonValue) {
  const root = objectValue(response ?? undefined);
  const data = objectValue(root?.data);
  for (const hotelValue of arrayValue(data?.hotels)) {
    const hotel = objectValue(hotelValue);
    for (const rateValue of arrayValue(hotel?.rates)) {
      const rate = objectValue(rateValue);
      if (rate) return rate;
    }
  }
  return null;
}

function rateEvidence(response: InventoryJsonValue, selectedHash?: string): RatehawkCertificationRateEvidence {
  const rate = selectedHash
    ? objectValue(conradResponseRates(response).find((value) => conradRateHash(value) === selectedHash))
    : firstRate(response);
  const roomData = objectValue(rate?.room_data_trans);
  const mealData = objectValue(rate?.meal_data);
  const paymentOptions = objectValue(rate?.payment_options);
  const payment = objectValue(arrayValue(paymentOptions?.payment_types)[0]);
  const penalties = objectValue(payment?.cancellation_penalties);
  const taxes = objectValue(payment?.tax_data);
  return {
    roomName: boundedText(rate?.room_name)
      ?? boundedText(roomData?.main_name)
      ?? boundedText(roomData?.main_room_type),
    meal: boundedText(rate?.meal) ?? boundedText(mealData?.value),
    dailyPrices: arrayValue(rate?.daily_prices)
      .flatMap((value) => {
        const normalized = typeof value === "string" || typeof value === "number"
          ? String(value)
          : "";
        return normalized && normalized.length <= 32 ? [normalized] : [];
      })
      .slice(0, 31),
    paymentType: boundedText(payment?.type, 32),
    paymentAmount: boundedText(payment?.amount, 32),
    paymentCurrency: boundedText(payment?.currency_code, 8),
    freeCancellationBefore: boundedText(penalties?.free_cancellation_before, 64),
    cancellationPolicyCount: Math.min(arrayValue(penalties?.policies).length, 100),
    taxCount: Math.min(arrayValue(taxes?.taxes).length, 100),
  };
}

function responseCounts(response: InventoryJsonValue) {
  const root = objectValue(response ?? undefined);
  const data = objectValue(root?.data);
  const hotels = arrayValue(data?.hotels);
  return {
    hotelCount: hotels.length,
    rateCount: hotels.reduce<number>((count, value) => {
      const hotel = objectValue(value);
      return count + arrayValue(hotel?.rates).length;
    }, 0),
  };
}

function scenarioPropertyName(scenario: Scenario) {
  return scenario.hotelId === 10004834 ? "Conrad Los Angeles" : "Rosa Bell Motel";
}

function assertExpectedOutcome(
  scenario: Scenario,
  final: Awaited<ReturnType<typeof pollRatehawkBookingUntilFinal>>,
  prebook: InventoryJsonValue,
) {
  if (scenario.id === "unknown_soldout") {
    if (final.status !== "failed" || final.error !== "soldout") {
      throw new RatehawkCertificationRunnerError("unexpected_outcome", {
        status: final.status,
        error: final.status === "failed" ? final.error : null,
        attempts: final.attempts,
      });
    }
    return;
  }
  if (scenario.id === "unknown_book_limit") {
    if (final.status !== "failed" || final.error !== "book_limit") {
      throw new RatehawkCertificationRunnerError("unexpected_outcome", {
        status: final.status,
        error: final.status === "failed" ? final.error : null,
        attempts: final.attempts,
      });
    }
    return;
  }
  if (final.status !== "confirmed"
    || (scenario.id === "price_change" && !prebookPriceChanged(prebook))) {
    throw new RatehawkCertificationRunnerError("unexpected_outcome", {
      status: final.status,
      error: final.status === "failed" ? final.error : null,
      attempts: final.attempts,
    });
  }
}

function dateOnly(date: Date) {
  return date.toISOString().slice(0, 10);
}

function addDays(date: Date, days: number) {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

function deterministicUuid(value: string) {
  const bytes = Buffer.from(createHash("sha256").update(value).digest().subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function partnerOrderId(scenario: Scenario, operationId?: string, attempt?: number) {
  const id = operationId
    ? deterministicUuid(`ratehawk-certification:${operationId}:${scenario.id}:${attempt ?? 1}`)
    : randomUUID();
  return scenario.orderSuffix ? `${id}_${scenario.orderSuffix}` : id;
}

function retryableTransportFailure(error: unknown) {
  return (error instanceof InventorySupplierResponseError && (error.status ?? 0) >= 500)
    || (error instanceof InventorySandboxTransportError
      && ["timeout", "network_error"].includes(error.code));
}

async function request(
  requestValue: Parameters<typeof executeInventorySandboxRequest>[0],
  options: {
    environment: Record<string, string | undefined>;
    fetcher?: InventorySandboxFetch;
    timeoutMs?: number;
  },
) {
  return executeInventorySandboxRequest(requestValue, options);
}

// The route has a 300-second ceiling. Keep ten seconds outside this workflow,
// then reserve another twenty-five seconds for the status request made at the
// polling deadline, sandbox cancellation, and response serialization.
const certificationExecutionBudgetMs = 290_000;
const certificationPostPollingReserveMs = 25_000;
const certificationStatusPollingTimeoutMs = 180_000;
const minimumStatusPollingTimeoutMs = 1_000;
const cancellationRetryIntervalMs = 3_000;
const cancellationMaximumAttempts = 3;
const retryableCancellationErrors = new Set(["lock", "order_not_found", "unknown"]);

export const conradCertificationStay = { checkIn: "2027-01-14", checkOut: "2027-01-16" };
const conradRequestedRate = "Junior Suite (smoking, bed type is subject to availability (child meal not included))";

function normalizeRoomName(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function conradRateHash(rateValue: InventoryJsonValue) {
  const rate = objectValue(rateValue);
  const name = boundedText(rate?.room_name);
  const hash = rate?.book_hash;
  if (name && normalizeRoomName(name) === normalizeRoomName(conradRequestedRate)
    && typeof hash === "string" && hash.length > 0 && hash.length <= 256) return hash;
  return null;
}

function conradResponseRates(response: InventoryJsonValue) {
  const root = objectValue(response);
  const data = objectValue(root?.data);
  if (root?.status !== "ok" || !Array.isArray(data?.hotels)) {
    throw new RatehawkCertificationRunnerError("invalid_response");
  }
  return data.hotels.flatMap((value) => arrayValue(objectValue(value)?.rates));
}

function requireConradRateHash(response: InventoryJsonValue) {
  for (const rate of conradResponseRates(response)) {
    const hash = conradRateHash(rate);
    if (hash) return hash;
  }
  throw new RatehawkCertificationRunnerError("conrad_rate_unavailable");
}

async function searchScenarioRates(
  scenario: Scenario,
  stay: { checkIn: string; checkOut: string },
  environment: Record<string, string | undefined>,
  fetcher?: InventorySandboxFetch,
) {
  const keyId = environment.HOTEL_INVENTORY_RATEHAWK_KEY_ID?.trim();
  const apiKey = environment.HOTEL_INVENTORY_RATEHAWK_API_KEY?.trim();
  if (!keyId || !apiKey) throw new RatehawkCertificationRunnerError("credentials_not_ready");
  return request(buildRatehawkSandboxHotelpageRequest({
    keyId,
    apiKey,
    payload: {
      checkin: stay.checkIn,
      checkout: stay.checkOut,
      residency: scenario.residency,
      language: "en",
      guests: scenario.searchGuests,
      hid: scenario.hotelId,
      currency: "USD",
    },
  }), { environment, fetcher, timeoutMs: 5_000 });
}

export async function checkConradCertificationRate(
  environment: Record<string, string | undefined>,
  fetcher?: InventorySandboxFetch,
) {
  const scenario = scenarios.multiroom;
  const response = await searchScenarioRates(scenario, conradCertificationStay, environment, fetcher);
  const rates = conradResponseRates(response);
  const juniorSuiteNames = new Set<string>();
  let namedRateCount = 0;
  for (const value of rates) {
    const rate = objectValue(value);
    const name = boundedText(rate?.room_name);
    if (!name) continue;
    namedRateCount++;
    const normalized = normalizeRoomName(name);
    if (normalized.includes("junior suite")) juniorSuiteNames.add(name);
  }
  return {
    hotelId: scenario.hotelId,
    stay: conradCertificationStay,
    residency: scenario.residency,
    rooms: scenario.searchGuests,
    requestedRate: conradRequestedRate,
    rateCount: rates.length,
    namedRateCount,
    exactRateAvailable: rates.some(conradRateHash),
    juniorSuiteNames: [...juniorSuiteNames].slice(0, 20),
  };
}

function supplierTextList(value: InventoryJsonValue | undefined) {
  return arrayValue(value).filter((entry): entry is string => typeof entry === "string");
}

function supplierImages(value: Record<string, InventoryJsonValue> | null) {
  const extended = arrayValue(value?.images_ext).map((entry) => objectValue(entry)?.url);
  const raw = [...extended, ...supplierTextList(value?.images)];
  return [...new Set(raw.flatMap((image) => {
    if (typeof image !== "string") return [];
    try {
      const url = new URL(image.replace("{size}", "1024x768"));
      return ["https://cdn.ratehawk.net", "https://cdn.worldota.net"].includes(url.origin)
        && !url.username && !url.password
        ? [url.href] : [];
    } catch {
      return [];
    }
  }))];
}

function roomGroupKey(value: InventoryJsonValue | undefined) {
  const fields = objectValue(value);
  if (!fields || Object.keys(fields).length === 0) return null;
  return JSON.stringify(Object.entries(fields).sort(([a], [b]) => a.localeCompare(b)));
}

function mergeRoomAmenities(room: string[], rate: string[]) {
  const amenities = new Set([...room, ...rate]);
  for (const priority of [
    ["no-window", "window"],
    ["shared-bathroom", "external-private-bathroom", "private-bathroom"],
    ["non-smoking", "smoking"],
  ]) {
    const first = priority.findIndex((value) => amenities.has(value));
    if (first >= 0) priority.slice(first + 1).forEach((value) => amenities.delete(value));
  }
  return [...amenities];
}

export async function getRatehawkRecordingDetails(
  scenarioId: "multiroom" | "price_change",
  environment: Record<string, string | undefined>,
  fetcher?: InventorySandboxFetch,
  now = new Date(),
) {
  const scenario = scenarios[scenarioId];
  const stay = scenarioId === "multiroom" ? conradCertificationStay : {
    checkIn: dateOnly(addDays(now, 30)),
    checkOut: dateOnly(addDays(now, 32)),
  };
  const keyId = environment.HOTEL_INVENTORY_RATEHAWK_KEY_ID?.trim();
  const apiKey = environment.HOTEL_INVENTORY_RATEHAWK_API_KEY?.trim();
  if (!keyId || !apiKey) throw new RatehawkCertificationRunnerError("credentials_not_ready");
  const search = await searchScenarioRates(scenario, stay, environment, fetcher);
  const hotel = arrayValue(objectValue(objectValue(search)?.data)?.hotels)
    .map(objectValue).find((item) => item?.hid === scenario.hotelId);
  if (!hotel) throw new RatehawkCertificationRunnerError("invalid_response");
  const legacyId = boundedText(hotel.id, 150);
  let content: Record<string, InventoryJsonValue> | null = null;
  if (legacyId) {
    try {
      const response = await request(buildRatehawkSandboxHotelContentRequest({
        keyId, apiKey, hotelId: legacyId,
      }), { environment, fetcher });
      const hotelContent = objectValue(objectValue(response)?.data);
      if (hotelContent && (typeof hotelContent.hid === "number"
        ? hotelContent.hid === scenario.hotelId
        : hotelContent.id === legacyId)) content = hotelContent;
    } catch {
      // The rate results are still useful when the sandbox does not serve static content.
    }
  }
  const groups = new Map(arrayValue(content?.room_groups).flatMap((item) => {
    const room = objectValue(item);
    const key = roomGroupKey(room?.rg_ext);
    return key ? [[key, room] as const] : [];
  }));
  const rates = arrayValue(hotel.rates).flatMap((item) => {
    const rate = objectValue(item);
    if (!rate) return [];
    const key = roomGroupKey(rate.rg_ext);
    const group = key ? groups.get(key) ?? null : null;
    const roomName = boundedText(rate.room_name);
    const roomData = objectValue(rate.room_data_trans);
    return [{
      name: roomName ?? boundedText(roomData?.main_name),
      requestedConradSuite: scenarioId === "multiroom" && Boolean(conradRateHash(rate)),
      dailyPrices: arrayValue(rate.daily_prices).filter((value) => typeof value === "string" || typeof value === "number"),
      meal: boundedText(objectValue(rate.meal_data)?.value) ?? boundedText(rate.meal),
      hasChildMeal: objectValue(rate.meal_data)?.has_breakfast_for_children ?? null,
      images: supplierImages(group),
      amenities: mergeRoomAmenities(supplierTextList(group?.room_amenities), supplierTextList(rate.amenities_data)),
      paymentOptions: arrayValue(objectValue(rate.payment_options)?.payment_types).flatMap((value) => {
        const payment = objectValue(value);
        return payment ? [{
          type: boundedText(payment.type),
          currency: boundedText(payment.currency_code),
          amount: boundedText(payment.show_amount) ?? boundedText(payment.amount),
          taxData: payment.tax_data ?? null,
          cancellation: payment.cancellation_penalties ?? null,
        }] : [];
      }),
    }];
  });
  return {
    hotelId: scenario.hotelId,
    name: boundedText(content?.name) ?? scenarioPropertyName(scenario),
    stay,
    residency: scenario.residency,
    rooms: scenario.searchGuests,
    priceIncreasePercent: scenario.priceIncreasePercent,
    hotelContent: content ? {
      address: boundedText(content.address),
      description: arrayValue(content.description_struct).flatMap((value) => {
        const item = objectValue(value);
        return item ? [{ title: boundedText(item.title), paragraphs: supplierTextList(item.paragraphs) }] : [];
      }),
      stars: typeof content.star_rating === "number" ? content.star_rating : null,
      checkIn: boundedText(content.check_in_time),
      checkOut: boundedText(content.check_out_time),
      images: supplierImages(content),
      roomGroups: arrayValue(content.room_groups).flatMap((item) => {
        const group = objectValue(item);
        const name = boundedText(group?.name);
        const images = supplierImages(group);
        const amenities = supplierTextList(group?.room_amenities);
        return name && (images.length || amenities.length) ? [{ name, images, amenities }] : [];
      }),
      metapolicyExtra: typeof content.metapolicy_extra_info === "string" ? content.metapolicy_extra_info : null,
      metapolicy: content.metapolicy_struct ?? null,
    } : null,
    rates,
  };
}

export async function runRatehawkCertificationScenario(options: {
  environment: Record<string, string | undefined>;
  scenarioId: RatehawkCertificationScenarioId;
  operationId?: string;
  onPartnerOrderId?: (partnerOrderId: string) => Promise<void>;
  fetcher?: InventorySandboxFetch;
  now?: Date;
  stayDates?: { checkIn: string; checkOut: string };
  requireConradJuniorSuite?: boolean;
  executionNow?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
}): Promise<RatehawkCertificationScenarioResult> {
  const executionNow = options.executionNow ?? Date.now;
  const executionStartedAt = executionNow();
  const sleep = options.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => {
    setTimeout(resolve, milliseconds);
  }));
  const keyId = options.environment.HOTEL_INVENTORY_RATEHAWK_KEY_ID?.trim();
  const apiKey = options.environment.HOTEL_INVENTORY_RATEHAWK_API_KEY?.trim();
  if (!keyId || !apiKey) throw new RatehawkCertificationRunnerError("credentials_not_ready");

  const scenario = scenarios[options.scenarioId];
  const now = options.now ? new Date(options.now) : new Date();
  if (!scenario || Number.isNaN(now.getTime())) {
    throw new RatehawkCertificationRunnerError("invalid_response");
  }
  const defaultCheckIn = dateOnly(addDays(now, 30));
  const defaultCheckOut = dateOnly(addDays(now, 32));
  const checkin = options.stayDates?.checkIn ?? defaultCheckIn;
  const checkout = options.stayDates?.checkOut ?? defaultCheckOut;
  const checkInDate = new Date(`${checkin}T00:00:00Z`);
  const checkOutDate = new Date(`${checkout}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(checkin)
    || !/^\d{4}-\d{2}-\d{2}$/.test(checkout)
    || !Number.isFinite(checkInDate.getTime())
    || !Number.isFinite(checkOutDate.getTime())
    || checkOutDate <= checkInDate) {
    throw new RatehawkCertificationRunnerError("invalid_response");
  }
  const hotelpage = await searchScenarioRates(
    scenario, { checkIn: checkin, checkOut: checkout }, options.environment, options.fetcher,
  );
  const requireExactRate = scenario.id === "multiroom" && options.requireConradJuniorSuite === true;
  const rateHash = requireExactRate ? requireConradRateHash(hotelpage) : firstHash(hotelpage, "book_hash");
  const prebook = await request(buildRatehawkSandboxHotelPrebookRequest({
    keyId,
    apiKey,
    rateHash,
    priceIncreasePercent: scenario.priceIncreasePercent,
  }), { environment: options.environment, fetcher: options.fetcher, timeoutMs: 60_000 });
  // Prebook must still identify the requested suite before any supplier order is created.
  const bookHash = requireExactRate ? requireConradRateHash(prebook) : firstHash(prebook, "book_hash");

  let acceptedPayment: ReturnType<typeof paymentType> | null = null;
  let partnerOrderAttempt = 0;
  const bookingForm = await createRatehawkBookingFormWithRetry({
    createPartnerOrderId: () => {
      partnerOrderAttempt += 1;
      return partnerOrderId(scenario, options.operationId, partnerOrderAttempt);
    },
    isRetryableTransportFailure: retryableTransportFailure,
    requestBookingForm: async (currentPartnerOrderId) => {
      const response = await request(buildRatehawkSandboxBookingFormRequest({
        keyId,
        apiKey,
        partnerOrderId: currentPartnerOrderId,
        bookHash,
        userIp: "203.0.113.10",
      }), { environment: options.environment, fetcher: options.fetcher, timeoutMs: 5_000 });
      if (objectValue(response ?? undefined)?.status === "ok") acceptedPayment = paymentType(response);
      return response;
    },
  });
  if (bookingForm.status !== "accepted" || !acceptedPayment) {
    throw new RatehawkCertificationRunnerError("booking_form_failed");
  }
  const evidencePayment = acceptedPayment as NonNullable<ReturnType<typeof paymentType>>;
  const acceptedPartnerOrderId = bookingForm.partnerOrderId;
  const ratehawkKeyId = keyId;
  const ratehawkApiKey = apiKey;

  async function cancelAllocatedOrder() {
    let cancellation: ReturnType<typeof parseRatehawkCancellationResponse> | null = null;
    for (let attempt = 1; attempt <= cancellationMaximumAttempts; attempt += 1) {
      try {
        cancellation = parseRatehawkCancellationResponse(await request(
          buildRatehawkSandboxBookingCancelRequest({
            keyId: ratehawkKeyId,
            apiKey: ratehawkApiKey,
            partnerOrderId: acceptedPartnerOrderId,
          }),
          { environment: options.environment, fetcher: options.fetcher, timeoutMs: 5_000 },
        ));
        break;
      } catch (error) {
        const retryable = error instanceof RatehawkBookingResponseError
          && error.supplierError !== null
          && retryableCancellationErrors.has(error.supplierError);
        const remainingMs = certificationExecutionBudgetMs
          - Math.max(0, executionNow() - executionStartedAt);
        if (!retryable || attempt === cancellationMaximumAttempts
          || remainingMs <= cancellationRetryIntervalMs) {
          throw error;
        }
        await sleep(cancellationRetryIntervalMs);
      }
    }
    return cancellation;
  }

  let completedCancellation: ReturnType<typeof parseRatehawkCancellationResponse> | null = null;
  try {
    await options.onPartnerOrderId?.(acceptedPartnerOrderId);
    try {
      await request(buildRatehawkSandboxBookingFinishRequest({
        keyId,
        apiKey,
        partnerOrderId: acceptedPartnerOrderId,
        user: { email: "certification@iratepilot.com", phone: "+15555550100" },
        supplier: {
          firstName: "IRatePilot",
          lastName: "Certification",
          email: "certification@iratepilot.com",
          phone: "+15555550100",
        },
        rooms: scenario.rooms,
        paymentType: acceptedPayment,
      }), { environment: options.environment, fetcher: options.fetcher, timeoutMs: 5_000 });
    } catch (error) {
      // ETG's documented unknown_* sandbox cases deliberately return HTTP 500
      // from Booking Finish before the status endpoint resolves the final result.
      // Continue only for those explicit certification suffixes; every other
      // supplier error remains fail-closed.
      const expectedUnknownFinish = scenario.orderSuffix !== undefined
        && error instanceof InventorySupplierResponseError
        && error.code === "supplier_error"
        && typeof error.status === "number"
        && error.status >= 500
        && error.status < 600;
      if (!expectedUnknownFinish) throw error;
    }

    const elapsedBeforePollingMs = Math.max(0, executionNow() - executionStartedAt);
    const remainingPollingMs = certificationExecutionBudgetMs
      - certificationPostPollingReserveMs
      - elapsedBeforePollingMs;
    if (remainingPollingMs < minimumStatusPollingTimeoutMs) {
      throw new RatehawkCertificationRunnerError("execution_budget_exhausted");
    }

    const final = await pollRatehawkBookingUntilFinal({
      partnerOrderId: acceptedPartnerOrderId,
      isRetryableTransportFailure: retryableTransportFailure,
      checkStatus: (currentPartnerOrderId) => request(buildRatehawkSandboxBookingStatusRequest({
        keyId,
        apiKey,
        partnerOrderId: currentPartnerOrderId,
      }), { environment: options.environment, fetcher: options.fetcher, timeoutMs: 5_000 }),
      timeoutMs: Math.min(certificationStatusPollingTimeoutMs, remainingPollingMs),
      now: executionNow,
      sleep,
    });

    completedCancellation = final.status === "confirmed" ? await cancelAllocatedOrder() : null;
    assertExpectedOutcome(scenario, final, prebook);

    return {
      scenario: scenario.id,
      hotelId: scenario.hotelId,
      checkIn: checkin,
      checkOut: checkout,
      residency: scenario.residency,
      roomCount: scenario.rooms.length,
      priceChanged: prebookPriceChanged(prebook),
      partnerOrderId: acceptedPartnerOrderId,
      finalStatus: final.status,
      finalError: final.status === "failed" ? final.error : null,
      bookingFormAttempts: bookingForm.attempts,
      statusAttempts: final.attempts,
      cancelled: completedCancellation?.cancelled === true,
      cancellationAmount: completedCancellation?.amountPayable ?? null,
      cancellationCurrency: completedCancellation?.currencyCode ?? null,
      evidence: {
        propertyName: scenarioPropertyName(scenario),
        rate: rateEvidence(prebook, requireExactRate ? bookHash : undefined),
        steps: [
          {
            step: "Hotelpage search",
            endpoint: "/api/b2b/v3/search/hp/",
            requestSummary: `Hotel ${scenario.hotelId}; ${checkin} to ${checkout}; residency ${scenario.residency.toUpperCase()}; ${scenario.searchGuests.length} room request(s).`,
            responseSummary: (() => {
              const counts = responseCounts(hotelpage);
              return `Supplier status ok; ${counts.hotelCount} hotel(s) and ${counts.rateCount} rate(s) returned; selected rate hash withheld.`;
            })(),
          },
          {
            step: "Prebook",
            endpoint: "/api/b2b/v3/hotel/prebook/",
            requestSummary: `Selected rate hash withheld${scenario.priceIncreasePercent === undefined ? "" : `; allowed price increase ${scenario.priceIncreasePercent}%`}.`,
            responseSummary: `Supplier status ok; price changed ${prebookPriceChanged(prebook) ? "yes" : "no"}; booking hash withheld.`,
          },
          {
            step: "Booking form",
            endpoint: "/api/b2b/v3/hotel/order/booking/form/",
            requestSummary: `Partner order ${acceptedPartnerOrderId}; booking hash and IP withheld.`,
            responseSummary: `Accepted after ${bookingForm.attempts} attempt(s); ${evidencePayment.type} payment ${evidencePayment.amount} ${evidencePayment.currencyCode}.`,
          },
          {
            step: "Booking finish",
            endpoint: "/api/b2b/v3/hotel/order/booking/finish/",
            requestSummary: `${scenario.rooms.length} room(s); ${scenario.rooms.reduce((count, room) => count + room.guests.length, 0)} synthetic guest(s); contact details withheld.`,
            responseSummary: "Supplier accepted the sandbox booking for asynchronous final-status resolution.",
          },
          {
            step: "Final status",
            endpoint: "/api/b2b/v3/hotel/order/booking/finish/status/",
            requestSummary: `Partner order ${acceptedPartnerOrderId}.`,
            responseSummary: `${final.status} after ${final.attempts} status attempt(s).`,
          },
          {
            step: "Cancellation",
            endpoint: "/api/b2b/v3/hotel/order/cancel/",
            requestSummary: `Partner order ${acceptedPartnerOrderId}.`,
            responseSummary: completedCancellation?.cancelled
              ? `Cancelled; amount payable ${completedCancellation.amountPayable ?? "not returned"} ${completedCancellation.currencyCode ?? ""}`.trim()
              : "Cancellation was not confirmed.",
          },
        ],
        safetyNote: "Sanitized evidence only: credentials, authorization headers, hashes, IP addresses, guest identities, and contact details are never returned to the reviewer page.",
      },
    };
  } catch (error) {
    let cancelled = completedCancellation?.cancelled === true;
    if (!cancelled) {
      try {
        cancelled = (await cancelAllocatedOrder())?.cancelled === true;
      } catch {
        // The caller receives the partial order ID and records it for manual
        // follow-up when immediate compensation cannot be confirmed.
      }
    }
    throw new RatehawkCertificationPartialFailure(
      acceptedPartnerOrderId,
      cancelled,
      error,
    );
  }
}
