import Link from "next/link";
import { notFound } from "next/navigation";
import { SiteHeader } from "@/components/layout/site-header";
import { SiteFooter } from "@/components/layout/site-footer";
import { RatehawkGuestCheckout } from "@/components/ratehawk/guest-checkout";
import { RatehawkPhotos } from "@/components/ratehawk/hotel-disclosures";
import { requireUser } from "@/lib/auth/require-user";
import { parseHotelStay, type SearchParamsRecord } from "@/lib/marketplace-search";
import { isRatehawkCertificationReviewer } from "@/lib/ratehawk/certification-review-access";
import { signRatehawkGuestRate } from "@/lib/ratehawk/guest-rate-token.server";
import { readRatehawkGuestOccupancy } from "@/lib/ratehawk/guest-search";
import type { InventoryJsonValue } from "@/services/hotel-suppliers/inventory-response.server";
import { loadRatehawkGuestRates } from "@/services/hotel-suppliers/ratehawk-guest-rates.server";
import { getRatehawkTestHotel } from "@/services/hotel-suppliers/ratehawk-certification-search.server";

export const dynamic = "force-dynamic";
export const metadata = { robots: { index: false, follow: false } };

const titles: Record<string, string> = {
  add_fee: "Additional fees", check_in_check_out: "Check-in and checkout", children: "Children",
  children_meal: "Children’s meals", cot: "Cots", deposit: "Deposits", extra_bed: "Extra beds",
  internet: "Internet", meal: "Meals", no_show: "No-show policy", parking: "Parking",
  pets: "Pets", shuttle: "Shuttle service", visa: "Visa information",
};

function readable(key: string) {
  return key.replaceAll("_", " ").replaceAll("-", " ");
}

function Policy({ value }: { value: InventoryJsonValue }) {
  if (value == null || value === "") return <span>Details unavailable</span>;
  if (Array.isArray(value)) return value.length ? <ul className="list-disc pl-5">
    {value.map((entry, index) => <li key={index}><Policy value={entry} /></li>)}
  </ul> : <span>No details supplied</span>;
  if (typeof value === "object") return <dl className="pl-2">
    {Object.entries(value).map(([key, entry]) => <div key={key} className="flex gap-2">
      <dt className="capitalize font-medium">{readable(key)}</dt><dd><Policy value={entry} /></dd>
    </div>)}
  </dl>;
  return <span>{typeof value === "boolean" ? value ? "Yes" : "No" : value}</span>;
}

export default async function RatehawkGuestHotelPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<SearchParamsRecord>;
}) {
  const auth = await requireUser();
  if ("error" in auth || !isRatehawkCertificationReviewer(auth.user.email)) notFound();
  const { id } = await params;
  const query = await searchParams;
  const hotelId = Number(id);
  if (!/^\d+$/.test(id) || !getRatehawkTestHotel(hotelId)) notFound();
  const occupancy = readRatehawkGuestOccupancy(query);
  const { criteria } = parseHotelStay(query);
  if (!occupancy || !criteria) notFound();
  const details = await loadRatehawkGuestRates(hotelId, criteria, occupancy, auth.user.id).catch(() => undefined);
  const search = new URLSearchParams({ destination: "Los Angeles", ratehawk: "1" });
  for (const [key, value] of Object.entries(query)) {
    if (typeof value === "string") search.set(key, value);
  }
  const searchUrl = "/search?" + search.toString();
  return <>
    <SiteHeader />
    <main className="container-page space-y-6 py-10">
      <Link className="underline" href={searchUrl} prefetch={false}>Back to hotel search</Link>
      {details === undefined ? <p role="status">RateHawk rates could not be loaded. Try opening this hotel again.</p>
        : !details ? <p role="status">No RateHawk rates were available for this hotel and stay. Try different dates.</p> : <>
        <div>
          <p className="section-kicker">Private test booking</p>
          <h1 className="text-4xl">{details.name}</h1>
          <p>{details.address}</p>
          <p>{criteria.checkIn} to {criteria.checkOut} · {occupancy.rooms.length} {occupancy.rooms.length === 1 ? "room" : "rooms"}</p>
        </div>
        <RatehawkPhotos images={details.images} name={details.name} />
        <RatehawkGuestCheckout
          occupancy={occupancy}
          publishableKey={process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY!}
          rates={details.rates.map(({ hash, ...rate }) => {
            const payment = rate.quotes.find((quote) => quote.currency === "USD" && quote.type === "deposit"
              && quote.amount > 0 && quote.amount <= 25_000);
            return {
              ...rate,
              selection: payment ? signRatehawkGuestRate({
                userId: auth.user.id, hash, occupancy, hotelId, roomName: rate.name.slice(0, 500),
                amountCents: Math.round(payment.amount * 100), stage: "rate",
                expiresAt: details.expiresAt, lookupId: details.lookupId,
              }) : null,
            };
          })}
          hotelPolicies={<section className="card space-y-4 p-6">
            <h2 className="text-2xl">Important hotel information</h2>
            {details.extraInfo && <p className="whitespace-pre-line">{details.extraInfo}</p>}
            {details.staticContentAvailable ? <dl className="space-y-3">
              {Object.entries(titles).map(([key, title]) => <div key={key}>
                <dt className="font-semibold">{title}</dt>
                <dd><Policy value={details.policies?.[key] ?? null} /></dd>
              </div>)}
            </dl> : <p>Hotel policies were unavailable from RateHawk for this search.</p>}
          </section>}
        />
      </>}
    </main>
    <SiteFooter />
  </>;
}
