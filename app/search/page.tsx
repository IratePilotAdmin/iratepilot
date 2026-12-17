import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { readRatehawkGuestOccupancy } from "@/lib/ratehawk/guest-search";
import { isRatehawkCertificationReviewer } from "@/lib/ratehawk/certification-review-access";
import { ShieldCheck } from "lucide-react";
import { SiteHeader } from "@/components/layout/site-header";
import { SiteFooter } from "@/components/layout/site-footer";
import { SearchForm } from "@/components/search/search-form";
import { SearchResults } from "@/components/search/search-results";
import { getMarketplaceHotels } from "@/lib/data/marketplace";
import { getHotelSearchHref, hasStayCriteria, parseMarketplaceSearch } from "@/lib/marketplace-search";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export default async function SearchPage({ searchParams }: { searchParams: SearchParams }) {
  const query = await searchParams;
  const reviewerSearch = query.ratehawk === "1";
  if (reviewerSearch) {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!isRatehawkCertificationReviewer(user?.email)) notFound();
  }
  const occupancy = reviewerSearch ? readRatehawkGuestOccupancy(query) : null;
  const search = parseMarketplaceSearch(query);
  if (reviewerSearch && hasStayCriteria(search.criteria) && !occupancy) {
    search.error = "Choose valid guests for each room and a citizenship.";
  }
  const marketplace = await getMarketplaceHotels(search.error ? null : search.criteria, occupancy ?? undefined);
  const hotels = search.error || (reviewerSearch && marketplace.source !== "ratehawk_sandbox") ? [] : marketplace.hotels;
  const { source } = marketplace;
  const availabilitySearch = hasStayCriteria(search.criteria);
  const searchKey = JSON.stringify([search.values, occupancy]);
  const hotelHrefs = Object.fromEntries(
    hotels.flatMap((hotel) => {
      if (source !== "ratehawk_sandbox") return [[hotel.slug, getHotelSearchHref(hotel.slug, search.criteria)]];
      if (!occupancy) return [];
      const stay = new URLSearchParams({
        checkIn: search.values.checkIn, checkOut: search.values.checkOut,
        guests: search.values.guests, childAges: search.values.childAges,
        rooms: JSON.stringify(occupancy.rooms), citizenship: occupancy.residency,
      });
      return [[hotel.slug, "/certification/ratehawk/hotels/" + hotel.slug.replace("ratehawk-sandbox-", "") + "?" + stay]];
    }),
  );
  return (
    <>
      <SiteHeader />
      <main>
        <section className="search-hero">
          <div className="container-page py-10 sm:py-14">
            <div className="flex flex-col justify-between gap-6 lg:flex-row lg:items-end">
              <div>
                <span className="section-kicker">Private-pilot marketplace</span>
                <h1 className="mt-3 text-4xl font-black tracking-tight text-slate-950 sm:text-5xl">Find a stay worth remembering.</h1>
                <p className="mt-3 text-slate-600">Curated hotels, resorts, and premium vacation homes. Approved partner inventory and private demo listings are clearly identified.</p>
              </div>
              <div className="ai-match-note"><ShieldCheck /><span><strong>{reviewerSearch || source === "ratehawk_sandbox" ? "RateHawk certification inventory" : source === "database" ? "Approved partner inventory" : "Private demo inventory"}</strong><small>{reviewerSearch ? "Private guest booking test" : source === "ratehawk_sandbox" ? "Sandbox search results · booking disabled" : source === "database" ? "Publication-reviewed marketplace listings" : "Sample properties · booking disabled"}</small></span></div>
            </div>
            <div className="mt-8"><SearchForm key={searchKey} initialValues={search.values} ratehawkReview={reviewerSearch} ratehawkOccupancy={occupancy ?? undefined} /></div>
          </div>
        </section>

        <section className="container-page py-10">
          {search.error ? (
            <div className="card p-8">
              <h2 className="text-xl font-bold">Check your search details</h2>
              <p className="mt-2 text-slate-600">{search.error}</p>
            </div>
          ) : hotels.length ? (
            <SearchResults
              key={searchKey}
              hotels={hotels}
              source={source}
              ratehawkGuestReview={Boolean(occupancy)}
              availabilitySearch={availabilitySearch}
              hotelHrefs={hotelHrefs}
            />
          ) : (
            <div className="card p-8">
              <h2 className="text-xl font-bold">No stays match this search</h2>
              <p className="mt-2 text-slate-600">Try different dates, fewer guests, or another destination.</p>
            </div>
          )}
        </section>
      </main>
      <SiteFooter />
    </>
  );
}
