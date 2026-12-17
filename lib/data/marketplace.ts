import { hotels as demoHotels, type Hotel } from "@/data/hotels";
import { fees } from "@/config/fees";
import { memberships, type MembershipTier } from "@/config/memberships";
import { createClient } from "@/lib/supabase/server";
import { getActiveMembershipTier } from "@/lib/memberships/eligibility";
import { inventoryLimits } from "@/lib/inventory-limits";
import { isHotelPublicationEnabled } from "@/lib/hotels/publication-gate";
import { isHotelMarketplaceLaunchAuthorized } from "@/lib/hotels/marketplace-launch-authorization";
import {
  getAvailableRoomRates,
  getAvailableRooms,
  hasStayCriteria,
  matchesMarketplaceDestination,
  type MarketplaceSearchCriteria,
  type SearchableRoom,
  type StayCriteria,
} from "@/lib/marketplace-search";
import type { RatehawkGuestOccupancy } from "@/lib/ratehawk/guest-search";

export type MarketplaceSource = "database" | "demo" | "ratehawk_sandbox";

type PropertyRow = {
  slug: string;
  name: string;
  city: string;
  country: string;
  star_rating: 4 | 5;
  description: string | null;
  image_url: string | null;
  amenities: string[] | null;
  guest_rating: number | null;
  review_count: number | null;
  rooms: Array<SearchableRoom & { id: string }> | null;
};

const fallbackImage = "https://images.unsplash.com/photo-1566073771259-6a8506099945?auto=format&fit=crop&w=1200&q=80";

export async function getMarketplaceHotels(
  criteria: MarketplaceSearchCriteria | null = null,
  ratehawkOccupancy?: RatehawkGuestOccupancy,
): Promise<{ hotels: Hotel[]; source: MarketplaceSource }> {
  if (hasStayCriteria(criteria)) {
    const { getRatehawkCertificationHotels } = await import(
      "@/services/hotel-suppliers/ratehawk-certification-search.server"
    );
    const certificationHotels = await getRatehawkCertificationHotels(criteria, { occupancy: ratehawkOccupancy });
    if (certificationHotels !== null) {
      return { hotels: certificationHotels, source: "ratehawk_sandbox" };
    }
  }
  if (!isHotelPublicationEnabled() || !await isHotelMarketplaceLaunchAuthorized()) {
    const hotels = criteria
      ? demoHotels.filter((hotel) => matchesMarketplaceDestination(hotel, criteria.destination))
      : demoHotels;
    return { hotels, source: "demo" };
  }

  try {
    // Public inventory must flow through the anon/authenticated RLS policies.
    // The service role would bypass the property-specific agreement expiry gate.
    const supabase = await createClient();
    const { data, error } = await supabase.from("properties")
      .select("slug,name,city,country,star_rating,description,image_url,amenities,guest_rating,review_count,partners!inner(status),rooms(id,active,base_rate,max_guests,inventory(stay_date,available_units,rate,direct_tax_amount,direct_mandatory_fee_amount))")
      .eq("active", true)
      .eq("pms_only", false)
      .eq("partners.status", "approved")
      .in("star_rating", [4, 5])
      .eq("rooms.active", true);
    if (error) throw error;

    const rows = (data || []) as PropertyRow[];
    const mapped = rows.flatMap((property): Hotel[] => {
      if (criteria && !matchesMarketplaceDestination(property, criteria.destination)) return [];
      const rates = hasStayCriteria(criteria)
        ? getAvailableRoomRates(property.rooms, criteria)
        : property.rooms
          ?.filter((room) => room.active)
          .map((room) => Number(room.base_rate))
          .filter((rate) => Number.isFinite(rate)
            && rate >= inventoryLimits.minNightlyRate
            && rate <= inventoryLimits.maxNightlyRate) || [];
      if (rates.length === 0) return [];
      return [{
        slug: property.slug,
        name: property.name,
        city: property.city,
        country: property.country,
        stars: property.star_rating,
        rating: Number(property.guest_rating || 0),
        reviews: property.review_count || 0,
        price: Math.min(...rates),
        image: property.image_url || fallbackImage,
        amenities: property.amenities || [],
        description: property.description || "A verified premium property in the iRatePilot marketplace."
      }];
    });
    return { hotels: mapped, source: "database" };
  } catch {
    const hotels = criteria
      ? demoHotels.filter((hotel) => matchesMarketplaceDestination(hotel, criteria.destination))
      : demoHotels;
    return { hotels, source: "demo" };
  }
}

export async function getMarketplaceHotel(slug: string, stay: StayCriteria | null = null) {
  const marketplace = await getMarketplaceHotels();
  if (marketplace.source === "database") {
    try {
      const supabase = await createClient();
      const { data } = await supabase.from("properties")
        .select("partners!inner(status),rooms(id,name,active,base_rate,max_guests,direct_rate_plan_name,direct_cancellation_policy,direct_bed_type,direct_refundable,direct_checkin_begin_time,direct_checkin_end_time,direct_checkin_instructions,direct_special_checkin_instructions,inventory(stay_date,available_units,rate,direct_tax_amount,direct_mandatory_fee_amount))")
        .eq("slug", slug).eq("active", true).eq("pms_only", false).eq("partners.status", "approved").eq("rooms.active", true).single();
      const roomRows = (data?.rooms || []) as Array<SearchableRoom & { id: string; name: string }>;
      const availableRooms = stay
        ? getAvailableRooms(roomRows, stay)
        : roomRows.filter((room) => {
          const rate = Number(room.base_rate);
          const maxGuests = Number(room.max_guests);
          return room.active
            && Number.isFinite(rate)
            && rate >= inventoryLimits.minNightlyRate
            && rate <= inventoryLimits.maxNightlyRate
            && Number.isFinite(maxGuests)
            && maxGuests >= inventoryLimits.minGuests
            && maxGuests <= inventoryLimits.maxGuests;
        }).map((room) => ({
          ...room,
          averageNightlyRate: Number(room.base_rate),
          staySubtotal: null,
          stayTaxTotal: null,
          stayMandatoryFeeTotal: null,
          stayTotal: null,
        }));
      const rooms = availableRooms.map((room) => ({
        id: room.id,
        name: room.name,
        baseRate: room.averageNightlyRate,
        maxGuests: room.max_guests,
        availabilityVerified: Boolean(stay),
        staySubtotal: room.staySubtotal,
        stayTaxTotal: room.stayTaxTotal,
        stayMandatoryFeeTotal: room.stayMandatoryFeeTotal,
        stayTotal: room.stayTotal,
        ratePlanName: room.direct_rate_plan_name,
        cancellationPolicy: room.direct_cancellation_policy,
        bedType: room.direct_bed_type,
        refundable: room.direct_refundable,
        checkinBeginTime: room.direct_checkin_begin_time,
        checkinEndTime: room.direct_checkin_end_time,
        checkinInstructions: room.direct_checkin_instructions,
        specialCheckinInstructions: room.direct_special_checkin_instructions,
      }));
      return { hotel: marketplace.hotels.find((item) => item.slug === slug), source: marketplace.source, rooms };
    } catch {}
  }
  return { hotel: marketplace.hotels.find((item) => item.slug === slug), source: marketplace.source, rooms: [] };
}

type TravelerBenefits = {
  tier: "none" | MembershipTier;
  serviceFeeRate: number;
  memberDiscountRate: number;
  rewardMultiplier: number;
};

const publicTravelerBenefits: TravelerBenefits = {
  tier: "none",
  serviceFeeRate: fees.serviceFeeRate,
  memberDiscountRate: 0,
  rewardMultiplier: 0,
};

export async function getTravelerBenefits(): Promise<TravelerBenefits> {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return publicTravelerBenefits;
    const { data, error } = await supabase.from("profiles")
      .select("membership_tier,membership_status")
      .eq("id", user.id)
      .single();
    if (error) throw error;
    const tier = getActiveMembershipTier(data);
    if (tier === "none") return publicTravelerBenefits;
    return {
      tier,
      serviceFeeRate: fees.serviceFeeRate,
      memberDiscountRate: memberships[tier].discountRate,
      rewardMultiplier: memberships[tier].rewardMultiplier,
    };
  } catch {
    return publicTravelerBenefits;
  }
}
