import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  runImport: vi.fn(),
  search: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: mocks.auth }));
vi.mock("@/services/hotel-suppliers/ratehawk-catalog-import.server", () => ({
  runRatehawkCatalogImport: mocks.runImport,
}));
vi.mock("@/services/hotel-suppliers/ratehawk-production-city-search.server", () => ({
  searchRatehawkProductionCity: mocks.search,
}));

import { GET } from "../app/api/cron/ratehawk-catalog/route";
import { POST } from "../app/api/admin/integrations/inventory/ratehawk/city-search/route";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("RateHawk catalog and city availability entry points", () => {
  it("requires the cron secret and leaves the importer idle while access is pending", async () => {
    vi.stubEnv("CRON_SECRET", "cron-test-secret");
    vi.stubEnv("HOTEL_INVENTORY_RATEHAWK_CONTENT_AUTHORIZED", "");
    const url = "https://example.test/api/cron/ratehawk-catalog";
    expect((await GET(new Request(url))).status).toBe(401);
    const authorized = new Request(url, { headers: { authorization: "Bearer cron-test-secret" } });
    expect(await (await GET(authorized)).json()).toEqual({ status: "awaiting_content_authorization" });
    expect(mocks.runImport).not.toHaveBeenCalled();
    vi.stubEnv("HOTEL_INVENTORY_RATEHAWK_CONTENT_AUTHORIZED", "true");
    mocks.runImport.mockResolvedValueOnce([{ countryId: 201, status: "failed" }]);
    expect((await GET(authorized)).status).toBe(502);
  });

  it("requires admin access and leaves city availability disabled until explicitly enabled", async () => {
    vi.stubEnv("HOTEL_INVENTORY_RATEHAWK_LIVE_SEARCH_ENABLED", "");
    const request = new Request("https://example.test/city-search", { method: "POST", body: "{}" });
    mocks.auth.mockResolvedValueOnce({ error: "Forbidden", status: 403 })
      .mockResolvedValueOnce({ user: { id: "admin" } });
    expect((await POST(request)).status).toBe(403);
    expect((await POST(request)).status).toBe(409);
    expect(mocks.search).not.toHaveBeenCalled();
  });
});
