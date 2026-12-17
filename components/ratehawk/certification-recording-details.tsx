import Image from "next/image";
import type { getRatehawkRecordingDetails } from "@/services/hotel-suppliers/ratehawk-certification-runner.server";

type RecordingDetails = Awaited<ReturnType<typeof getRatehawkRecordingDetails>>;

function SupplierDetails({ title, data }: { title: string; data: unknown }) {
  return <details className="mt-3 border border-neutral-200 p-3">
    <summary className="cursor-pointer font-medium">{title}</summary>
    {data == null
      ? <p className="mt-2 text-sm">RateHawk did not return this information.</p>
      : <pre className="mt-2 whitespace-pre-wrap break-words text-xs">{JSON.stringify(data, null, 2)}</pre>}
  </details>;
}

function Photos({ images, subject }: { images: string[]; subject: string }) {
  if (images.length === 0) return null;
  return <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
    {images.slice(0, 3).map((url, index) => <Image
      key={url} src={url} alt={`${subject}, photo ${index + 1}`} width={640} height={480}
      unoptimized className="aspect-4/3 w-full object-cover"
    />)}
  </div>;
}

export function RatehawkCertificationRecordingDetails({ details }: { details: RecordingDetails }) {
  const hotel = details.hotelContent;
  return <div className="mt-6 space-y-6">
    <fieldset className="grid gap-3 border border-neutral-300 p-4 sm:grid-cols-2 lg:grid-cols-4">
      <legend className="px-2 font-semibold">RateHawk search parameters</legend>
      <label className="grid gap-1 text-sm">Location<input readOnly value="Los Angeles" className="border p-2" /></label>
      <label className="grid gap-1 text-sm">Check-in<input readOnly type="date" value={details.stay.checkIn} className="border p-2" /></label>
      <label className="grid gap-1 text-sm">Check-out<input readOnly type="date" value={details.stay.checkOut} className="border p-2" /></label>
      <label className="grid gap-1 text-sm">Residency<select disabled value={details.residency} className="border p-2 text-neutral-950">
        <option value="uz">Uzbekistan</option><option value="us">United States</option>
      </select></label>
      <p className="text-sm">{details.rooms.length} room(s)</p>
      {details.rooms.map((room, index) => <div key={index} className="text-sm">
        <p>Room {index + 1}: {room.adults} adults, {room.children.length} children</p>
        {room.children.map((age, child) => <label key={child} className="mt-1 flex items-center gap-2">
          Child {child + 1} age <select disabled value={age} className="border p-1 text-neutral-950">
            <option value={age}>{age}</option>
          </select>
        </label>)}
      </div>)}
    </fieldset>
    <section className="border border-neutral-300 p-5">
      <h3 className="text-xl">{details.name} · {details.hotelId}</h3>
      {hotel ? <>
        <p className="mt-2 text-sm">{[hotel.address, hotel.stars ? `${hotel.stars} stars` : null,
          hotel.checkIn ? `Check-in ${hotel.checkIn}` : null, hotel.checkOut ? `Check-out ${hotel.checkOut}` : null].filter(Boolean).join(" · ")}</p>
        {hotel.description.map((entry, index) => <div key={index} className="mt-3 text-sm">
          {entry.title && <h4 className="font-semibold">{entry.title}</h4>}
          {entry.paragraphs.map((paragraph, position) => <p key={position}>{paragraph}</p>)}
        </div>)}
        <Photos images={hotel.images} subject={details.name} />
        <h4 className="mt-5 font-semibold">Important hotel information</h4>
        {hotel.metapolicyExtra && <p className="mt-2 whitespace-pre-wrap text-sm">{hotel.metapolicyExtra}</p>}
        <SupplierDetails title="Full hotel policies (metapolicy_struct)" data={hotel.metapolicy} />
        <SupplierDetails title="Additional hotel information (metapolicy_extra_info)" data={hotel.metapolicyExtra} />
        {hotel.roomGroups.length > 0 && <details className="mt-3 border border-neutral-200 p-3">
          <summary className="cursor-pointer font-medium">Hotel room photos and amenities</summary>
          {hotel.roomGroups.map((group, index) => <article key={index} className="mt-4 border-t pt-3">
            <h5 className="font-medium">{group.name}</h5>
            {group.amenities.length > 0 && <p className="text-sm">{group.amenities.join(", ")}</p>}
            <Photos images={group.images} subject={group.name} />
          </article>)}
        </details>}
      </> : <p className="mt-2 text-sm">Static hotel content was unavailable from RateHawk. The search rates are shown below.</p>}
    </section>
    <section className="border border-neutral-300 p-5">
      <h3 className="text-xl">Available room rates ({details.rates.length})</h3>
      {details.priceIncreasePercent !== undefined && <p className="mt-2 text-sm">The Rosa Bell prebook allows a price increase of up to {details.priceIncreasePercent}%. The booking result will show whether RateHawk returned a change.</p>}
      {details.rates.map((rate, index) => <article key={index} className="mt-4 border border-neutral-200 p-4">
        <h4 className="font-semibold">{rate.name ?? "Room name not returned"}</h4>
        {rate.requestedConradSuite && <p className="text-sm font-medium">Required Conrad certification rate</p>}
        <p className="mt-2 text-sm">Nightly prices in USD: {rate.dailyPrices.length ? rate.dailyPrices.join(" · ") : "Not returned"}</p>
        <p className="text-sm">Meals: {rate.meal ?? "Not returned"}{rate.hasChildMeal === false ? " · Child breakfast not included" : rate.hasChildMeal === true ? " · Child breakfast included" : ""}</p>
        {rate.amenities.length > 0 && <p className="text-sm">Room amenities: {rate.amenities.join(", ")}</p>}
        <Photos images={rate.images} subject={rate.name ?? "Room"} />
        {rate.paymentOptions.map((payment, position) => <div key={position} className="mt-3 border-t pt-3">
          <p className="text-sm font-medium">{[payment.type, payment.currency, payment.amount].filter(Boolean).join(" ") || "Payment option"}</p>
          <SupplierDetails title="Taxes and fees" data={payment.taxData} />
          <SupplierDetails title="Cancellation terms and penalties" data={payment.cancellation} />
        </div>)}
      </article>)}
    </section>
  </div>;
}
