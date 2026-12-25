import "server-only";

import {
  InventorySupplierResponseError,
  parseInventorySupplierResponse,
  type InventoryJsonValue,
} from "./inventory-response.server";
import type { InventorySandboxRequest } from "./inventory-sandbox-request.server";
import type { InventorySandboxFetch } from "./inventory-sandbox-transport.server";

export type RatehawkProductionTransportErrorCode =
  | "certification_not_approved"
  | "content_not_authorized"
  | "credentials_not_ready"
  | "invalid_request"
  | "invalid_timeout"
  | "timeout"
  | "network_error";

export class RatehawkProductionTransportError extends Error {
  constructor(readonly code: RatehawkProductionTransportErrorCode) {
    super(`RateHawk production transport failed (${code}).`);
    this.name = "RatehawkProductionTransportError";
  }
}

const productionSearchUrl = "https://api.ratehawk.com/api/b2b/v3/search/serp/hotels/";
export const ratehawkContentEndpoints = {
  filter_values: { method: "GET", url: "https://api.ratehawk.com/api/content/v1/filter_values" },
  hotel_ids_by_filter: { method: "POST", url: "https://api.ratehawk.com/api/content/v1/hotel_ids_by_filter/" },
  hotel_content_by_ids: { method: "POST", url: "https://api.ratehawk.com/api/content/v1/hotel_content_by_ids/" },
} as const;
export type RatehawkContentEndpoint = keyof typeof ratehawkContentEndpoints;
const maximumRequestBodyBytes = 1_000_000;
const maximumResponseBodyBytes = 5_000_000;
const unsafeHeaderValuePattern = /[\u0000-\u001f\u007f]/;

function configured(value: string | undefined, minimumLength: number) {
  const normalized = value?.trim() ?? "";
  return normalized.length >= minimumLength
    && !/^(?:changeme|example|placeholder|todo|unknown)$/i.test(normalized);
}

export function requireRatehawkProductionCredentials(environment: Record<string, string | undefined>) {
  if (environment.HOTEL_INVENTORY_RATEHAWK_CERTIFICATION_APPROVED?.trim().toLowerCase() !== "true") {
    throw new RatehawkProductionTransportError("certification_not_approved");
  }
  const keyId = environment.HOTEL_INVENTORY_RATEHAWK_PRODUCTION_KEY_ID?.trim() ?? "";
  const apiKey = environment.HOTEL_INVENTORY_RATEHAWK_PRODUCTION_API_KEY?.trim() ?? "";
  const sandboxKeyId = environment.HOTEL_INVENTORY_RATEHAWK_KEY_ID?.trim() ?? "";
  const sandboxApiKey = environment.HOTEL_INVENTORY_RATEHAWK_API_KEY?.trim() ?? "";
  if (!configured(keyId, 3) || !configured(apiKey, 8)
    || (keyId === sandboxKeyId && apiKey === sandboxApiKey)) {
    throw new RatehawkProductionTransportError("credentials_not_ready");
  }
  return { keyId, apiKey };
}

export function requireRatehawkContentCredentials(environment: Record<string, string | undefined>) {
  if (environment.HOTEL_INVENTORY_RATEHAWK_CONTENT_AUTHORIZED?.trim().toLowerCase() !== "true") {
    throw new RatehawkProductionTransportError("content_not_authorized");
  }
  const keyId = environment.HOTEL_INVENTORY_RATEHAWK_CONTENT_KEY_ID?.trim() ?? "";
  const apiKey = environment.HOTEL_INVENTORY_RATEHAWK_CONTENT_API_KEY?.trim() ?? "";
  if (!configured(keyId, 3) || !configured(apiKey, 8)
    || (keyId === environment.HOTEL_INVENTORY_RATEHAWK_KEY_ID?.trim()
      && apiKey === environment.HOTEL_INVENTORY_RATEHAWK_API_KEY?.trim())) {
    throw new RatehawkProductionTransportError("credentials_not_ready");
  }
  return { keyId, apiKey };
}

function validateRequest(request: InventorySandboxRequest, expectedUrl: string, method: "GET" | "POST") {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    throw new RatehawkProductionTransportError("invalid_request");
  }
  if (request.supplierId !== "ratehawk" || request.method !== method
    || url.href !== expectedUrl || url.username || url.password || url.hash
    || !request.headers.Authorization?.startsWith("Basic ")
    || (method === "POST" && (!request.body || Buffer.byteLength(request.body, "utf8") > maximumRequestBodyBytes))
    || (method === "GET" && request.body !== undefined)
    || Object.values(request.headers).some((value) => !value
      || value.length > 8192 || unsafeHeaderValuePattern.test(value))) {
    throw new RatehawkProductionTransportError("invalid_request");
  }
}

async function readBoundedBody(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let body = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > maximumResponseBodyBytes) {
      await reader.cancel();
      throw new InventorySupplierResponseError("ratehawk", "response_too_large", response.status);
    }
    body += decoder.decode(value, { stream: true });
  }
  return body + decoder.decode();
}

type ProductionRequestOptions = {
  environment: Record<string, string | undefined>;
  timeoutMs?: number;
  fetcher?: InventorySandboxFetch;
};

export async function executeRatehawkProductionSmokeRequest(
  request: InventorySandboxRequest,
  options: ProductionRequestOptions,
): Promise<InventoryJsonValue> {
  requireRatehawkProductionCredentials(options.environment);
  return executeRatehawkProductionRequest(request, options, productionSearchUrl, "POST");
}

export async function executeRatehawkProductionContentRequest(
  endpoint: RatehawkContentEndpoint,
  request: InventorySandboxRequest,
  options: ProductionRequestOptions,
): Promise<InventoryJsonValue> {
  requireRatehawkContentCredentials(options.environment);
  const { url, method } = ratehawkContentEndpoints[endpoint];
  return executeRatehawkProductionRequest(request, options, url, method, endpoint === "hotel_ids_by_filter");
}

async function executeRatehawkProductionRequest(
  request: InventorySandboxRequest,
  options: ProductionRequestOptions,
  expectedUrl: string,
  method: "GET" | "POST",
  allowBulkHotelIds = false,
): Promise<InventoryJsonValue> {
  validateRequest(request, expectedUrl, method);
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) {
    throw new RatehawkProductionTransportError("invalid_timeout");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await (options.fetcher ?? fetch)(request.url, {
      method: request.method,
      headers: { ...request.headers },
      body: request.body,
      signal: controller.signal,
      redirect: "error",
      cache: "no-store",
      credentials: "omit",
    });
    return parseInventorySupplierResponse({
      supplierId: "ratehawk",
      status: response.status,
      contentType: response.headers.get("content-type"),
      body: await readBoundedBody(response),
      allowBulkHotelIds,
    });
  } catch (error) {
    if (error instanceof InventorySupplierResponseError
      || error instanceof RatehawkProductionTransportError) throw error;
    if (error instanceof Error && error.name === "AbortError") {
      throw new RatehawkProductionTransportError("timeout");
    }
    throw new RatehawkProductionTransportError("network_error");
  } finally {
    clearTimeout(timeout);
  }
}
