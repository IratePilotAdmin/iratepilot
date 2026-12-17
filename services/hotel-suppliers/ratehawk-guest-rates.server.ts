import "server-only";

import { unstable_cache } from "next/cache";
import { isRatehawkCertificationReviewRuntime } from "@/lib/ratehawk/certification-review-access";
import type { RatehawkGuestOccupancy } from "@/lib/ratehawk/guest-search";
import type { StayCriteria } from "@/lib/marketplace-search";
import {
  buildRatehawkSandboxHotelContentRequest,
  buildRatehawkSandboxHotelpageRequest,
  buildRatehawkSandboxHotelPrebookRequest,
} from "./inventory-sandbox-request.server";
import type { InventoryJsonValue } from "./inventory-response.server";
import { executeInventorySandboxRequest } from "./inventory-sandbox-transport.server";
import { getRatehawkTestHotel } from "./ratehawk-certification-search.server";

function record(value: InventoryJsonValue | undefined) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function array(value: InventoryJsonValue | undefined) {
  return Array.isArray(value) ? value : [];
}

function label(value: InventoryJsonValue | undefined) {
  return typeof value === "string" ? value.trim() : "";
}

function money(value: InventoryJsonValue | undefined) {
  const amount = typeof value === "number" ? String(value) : label(value);
  return /^\d{1,8}(?:\.\d{1,2})?$/.test(amount) ? Number(amount) : null;
}

function roomKey(value: InventoryJsonValue | undefined) {
  const fields = record(value);
  if (!fields || Object.keys(fields).length === 0) return null;
  return JSON.stringify(Object.entries(fields).sort(([a], [b]) => a.localeCompare(b)));
}

function pictures(item: ReturnType<typeof record>) {
  const images = [...array(item?.images), ...array(item?.images_ext).map((value) => record(value)?.url)];
  return [...new Set(images.flatMap((value) => {
    const image = label(value);
    if (!image) return [];
    try {
      const url = new URL(image.replace("{size}", "1024x768"));
      return ["https://cdn.ratehawk.net", "https://cdn.worldota.net"].includes(url.origin)
        && !url.username && !url.password ? [url.href] : [];
    } catch {
      return [];
    }
  }))];
}

function toUtc(value: InventoryJsonValue | undefined) {
  const input = label(value);
  const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(input) ? input + "Z" : input;
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(normalized)) return null;
  const parsed = new Date(normalized);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function quoteDetails(rate: ReturnType<typeof record>) {
  const options = array(record(rate?.payment_options)?.payment_types);
  return options.flatMap((value) => {
    const payment = record(value);
    const amount = money(payment?.show_amount ?? payment?.amount);
    const currency = label(payment?.show_currency_code ?? payment?.currency_code);
    if (amount === null || !/^[A-Z]{3}$/.test(currency)) return [];
    const cancellation = record(payment?.cancellation_penalties);
    return [{
      amount,
      currency,
      type: label(payment?.type),
      taxes: array(record(payment?.tax_data)?.taxes).flatMap((item) => {
        const tax = record(item);
        const amount = money(tax?.amount);
        const currency = label(tax?.currency_code);
        const name = label(tax?.name);
        return amount === null || !/^[A-Z]{3}$/.test(currency) || !name ? [] : [{
          name, amount, currency, payableAtHotel: tax?.included_by_supplier === false,
        }];
      }),
      freeCancellationUntil: toUtc(cancellation?.free_cancellation_before),
      cancellationPenalties: array(cancellation?.policies).map((item) => {
        const policy = record(item);
        return { from: toUtc(policy?.start_at), until: toUtc(policy?.end_at), amount: money(
          policy?.amount_show ?? (label(payment?.currency_code) === currency ? policy?.amount_charge : undefined),
        ) };
      }),
    }];
  });
}

function reviewerCredentials() {
  const keyId = process.env.HOTEL_INVENTORY_RATEHAWK_KEY_ID?.trim();
  const apiKey = process.env.HOTEL_INVENTORY_RATEHAWK_API_KEY?.trim();
  if (!isRatehawkCertificationReviewRuntime() || !keyId || !apiKey) {
    throw new Error("RateHawk test inventory is unavailable.");
  }
  return { keyId, apiKey };
}

const loadTestHotelContent = unstable_cache(async (id: string, hid: number) => {
  const { keyId, apiKey } = reviewerCredentials();
  const response = record(await executeInventorySandboxRequest(
    buildRatehawkSandboxHotelContentRequest({ keyId, apiKey, hotelId: id }),
    { environment: process.env },
  ));
  const content = record(response?.data);
  if (response?.status !== "ok" || !content
    || (typeof content.hid === "number" ? content.hid !== hid : content.id !== id)) {
    throw new Error("RateHawk test hotel content is unavailable.");
  }
  return content;
}, ["ratehawk-guest-review-hotel-content-v1"], { revalidate: 86400 });

export async function loadRatehawkGuestRates(
  hid: number,
  stay: StayCriteria,
  occupancy: RatehawkGuestOccupancy,
) {
  const expectedHotel = getRatehawkTestHotel(hid);
  if (!expectedHotel) throw new Error("RateHawk test hotel is unavailable.");
  const credentials = reviewerCredentials();
  const raw = record(await executeInventorySandboxRequest(buildRatehawkSandboxHotelpageRequest({
    ...credentials,
    payload: {
      checkin: stay.checkIn, checkout: stay.checkOut, residency: occupancy.residency,
      guests: occupancy.rooms, hid, language: "en", currency: "USD",
    },
  }), { environment: process.env }));
  const hotel = array(record(raw?.data)?.hotels).map(record).find((item) => item?.hid === hid);
  if (raw?.status !== "ok" || !hotel) return null;

  const legacyId = label(hotel.id);
  const content = legacyId ? await loadTestHotelContent(legacyId, hid).catch(() => null) : null;
  const groups = new Map(array(content?.room_groups).flatMap((value) => {
    const group = record(value);
    const key = roomKey(group?.rg_ext);
    return key ? [[key, group] as const] : [];
  }));
  const rates = array(hotel.rates).flatMap((value) => {
    const rate = record(value);
    const hash = label(rate?.book_hash);
    if (!hash || hash.length > 256) return [];
    const key = roomKey(rate?.rg_ext);
    const room = key ? groups.get(key) ?? null : null;
    return [{
      hash,
      name: label(rate?.room_name) || label(record(rate?.room_data_trans)?.main_name) || "Room",
      meal: label(record(rate?.meal_data)?.value) || label(rate?.meal) || "Meal information unavailable",
      amenities: [...new Set([...array(room?.room_amenities), ...array(rate?.amenities_data)].map(label).filter(Boolean))],
      images: pictures(room),
      quotes: quoteDetails(rate),
    }];
  });
  return {
    name: expectedHotel.name,
    images: pictures(content),
    address: label(content?.address),
    policies: record(content?.metapolicy_struct),
    extraInfo: label(content?.metapolicy_extra_info),
    staticContentAvailable: Boolean(content),
    rates,
  };
}

export async function prebookRatehawkGuestRate(hash: string) {
  const raw = record(await executeInventorySandboxRequest(buildRatehawkSandboxHotelPrebookRequest({
    ...reviewerCredentials(), rateHash: hash, priceIncreasePercent: 10,
  }), { environment: process.env, timeoutMs: 60_000 }));
  const data = record(raw?.data);
  const rate = record(array(record(array(data?.hotels)[0])?.rates)[0]);
  const prebookHash = label(rate?.book_hash);
  const quote = quoteDetails(rate).find((option) => option.currency === "USD" && option.type === "deposit");
  if (raw?.status !== "ok" || !prebookHash.startsWith("p-") || !quote) {
    throw new Error("RateHawk could not confirm the selected rate.");
  }
  return { prebookHash, quote, priceChanged: record(data?.changes)?.price_changed === true };
}
