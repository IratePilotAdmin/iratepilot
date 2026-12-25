import "server-only";

import { createAdminClient } from "@/lib/supabase/admin";
import type { RatehawkContentEndpoint } from "./ratehawk-production-transport.server";

export async function reserveRatehawkRequestSlot(keyId: string, endpoint: "city_serp" | RatehawkContentEndpoint) {
  const { data, error } = await createAdminClient().rpc("reserve_ratehawk_request_slot", {
    p_key_id: keyId,
    p_endpoint: endpoint,
  });
  if (error || data !== true) throw new Error("The RateHawk request budget is unavailable or exhausted.");
}
