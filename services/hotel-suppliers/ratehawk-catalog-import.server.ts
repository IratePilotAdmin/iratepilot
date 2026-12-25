import "server-only";

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";
import { createRatehawkCatalogClient, ratehawkSupplierId } from "./ratehawk-production-catalog.server";
import { reserveRatehawkRequestSlot } from "./ratehawk-request-budget.server";

const scopeSchema = z.array(ratehawkSupplierId).min(1);
const importBatchSize = 25;

export async function runRatehawkCatalogImport(environment: Record<string, string | undefined>) {
  const supplier = createRatehawkCatalogClient({ environment, reserveSlot: reserveRatehawkRequestSlot });
  const countryIds = [...new Set(scopeSchema.parse(
    (environment.HOTEL_INVENTORY_RATEHAWK_CONTENT_COUNTRY_IDS ?? "").split(",").map(Number),
  ))];
  const admin = createAdminClient();
  const results = [];
  const timePerMarket = 230_000 / countryIds.length;

  for (const countryId of countryIds) {
    const deadline = Date.now() + timePerMarket;
    const leaseId = randomUUID();
    const claim = await admin.rpc("claim_ratehawk_catalog_import", {
      p_country_id: countryId,
      p_lease: leaseId,
    }).maybeSingle<{ watermark: string | null; pending_hids: number[] | null; next_offset: number }>();
    if (claim.error) throw new Error("Could not reserve RateHawk catalog import.");
    if (!claim.data) {
      results.push({ countryId, status: "up_to_date_or_running" });
      continue;
    }

    try {
      let hotelIds = claim.data.pending_hids;
      let offset = claim.data.next_offset;
      if (!hotelIds) {
        const startedAt = new Date().toISOString();
        hotelIds = await supplier.listHotelIds(countryId, claim.data.watermark);
        const saved = await admin.from("ratehawk_catalog_imports")
          .update({ pending_hids: hotelIds, started_at: startedAt })
          .eq("country_id", countryId).eq("lease_id", leaseId)
          .gt("lease_until", new Date().toISOString()).select("country_id").single();
        if (saved.error || !saved.data) throw new Error("Could not checkpoint the RateHawk hotel IDs.");
      }

      while (offset < hotelIds.length && Date.now() < deadline) {
        const batch = hotelIds.slice(offset, offset + importBatchSize);
        const hotels = await supplier.fetchHotels(batch);
        const saved = await admin.rpc("save_ratehawk_catalog_batch", {
          p_country_id: countryId,
          p_lease: leaseId,
          p_offset: offset,
          p_hotels: hotels,
        });
        if (saved.error) throw new Error("Could not save a RateHawk catalog batch.");
        offset += hotels.length;
      }

      if (offset === hotelIds.length) {
        const complete = await admin.rpc("complete_ratehawk_catalog_import", {
          p_country_id: countryId,
          p_lease: leaseId,
        });
        if (complete.error || complete.data !== true) throw new Error("Could not complete the RateHawk catalog import.");
      }
      results.push({
        countryId,
        status: offset === hotelIds.length ? "complete" : "in_progress",
        processed: offset,
        total: hotelIds.length,
      });
    } catch {
      results.push({ countryId, status: "failed" });
    } finally {
      // If the worker stops unexpectedly, the lease expires and the next run resumes the checkpoint.
      await admin.from("ratehawk_catalog_imports").update({ lease_id: null, lease_until: null })
        .eq("country_id", countryId).eq("lease_id", leaseId);
    }
  }
  return results;
}
