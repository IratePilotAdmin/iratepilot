"use client";

import { Search } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { SearchFormValues } from "@/lib/marketplace-search";
import { ratehawkTestCitizenships, type RatehawkGuestOccupancy } from "@/lib/ratehawk/guest-search";

export function SearchForm({ initialValues, ratehawkReview = false, ratehawkOccupancy }: {
  initialValues?: Partial<SearchFormValues>;
  ratehawkReview?: boolean;
  ratehawkOccupancy?: RatehawkGuestOccupancy;
}) {
  const router = useRouter();
  const [destination, setDestination] = useState(initialValues?.destination || "Miami Beach");
  const [checkIn, setCheckIn] = useState(initialValues?.checkIn || "");
  const [checkOut, setCheckOut] = useState(initialValues?.checkOut || "");
  const initialChildAges = initialValues?.childAges
    ? initialValues.childAges.split(",").filter(Boolean)
    : [];
  const initialGuestCount = Number(initialValues?.guests || 2);
  const [adults, setAdults] = useState(String(Math.max(1, initialGuestCount - initialChildAges.length)));
  const [childAges, setChildAges] = useState<string[]>(initialChildAges);

  const [rooms, setRooms] = useState<RatehawkGuestOccupancy["rooms"]>(ratehawkOccupancy?.rooms ?? [{ adults: 2, children: [] }]);
  const [citizenship, setCitizenship] = useState<RatehawkGuestOccupancy["residency"] | "">(ratehawkOccupancy?.residency ?? "");

  function updateRoom(index: number, room: RatehawkGuestOccupancy["rooms"][number]) {
    setRooms((current) => current.map((item, itemIndex) => itemIndex === index ? room : item));
  }

  function setChildCount(count: number) {
    setChildAges((current) => Array.from({ length: count }, (_, index) => current[index] ?? "0"));
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const selectedChildAges = ratehawkReview ? rooms.flatMap((room) => room.children) : childAges;
    const adultCount = ratehawkReview ? rooms.reduce((total, room) => total + room.adults, 0) : Number(adults);
    const guests = String(adultCount + selectedChildAges.length);
    const params = new URLSearchParams({
      destination,
      checkIn,
      checkOut,
      guests,
      childAges: selectedChildAges.join(","),
    });
    if (ratehawkReview) {
      params.set("ratehawk", "1");
      params.set("citizenship", citizenship);
      params.set("rooms", JSON.stringify(rooms));
    }
    router.push(`/search?${params.toString()}`);
  }

  return (
    <form onSubmit={submit} className="search-shell">
      <label><span>Where</span><input value={destination} onChange={(e) => setDestination(e.target.value)} placeholder="City, beach, or landmark" minLength={2} required /></label>
      <label><span>Check in</span><input type="date" value={checkIn} onChange={(e) => setCheckIn(e.target.value)} required /></label>
      <label><span>Check out</span><input type="date" value={checkOut} onChange={(e) => setCheckOut(e.target.value)} required /></label>
      {ratehawkReview ? <>
        <label><span>Rooms</span><select value={rooms.length} onChange={(event) => {
          const count = Number(event.target.value);
          setRooms((current) => Array.from({ length: count }, (_, index) => current[index] ?? { adults: 2, children: [] }));
        }}><option value={1}>1 room</option><option value={2}>2 rooms</option></select></label>
        <label><span>Guest citizenship</span><select required value={citizenship} onChange={(event) => {
          const country = ratehawkTestCitizenships.find(({ value }) => value === event.target.value);
          setCitizenship(country?.value ?? "");
        }}>
          <option value="">Select passport country</option>
          {ratehawkTestCitizenships.map(({ label, value }) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        {rooms.map((room, index) => (
          <fieldset key={index} className="grid gap-2">
            <legend>Room {index + 1}</legend>
            <label><span>Adults</span><select value={room.adults} onChange={(event) => updateRoom(index, { ...room, adults: Number(event.target.value) })}>
              {[1, 2, 3, 4, 5, 6].map((count) => <option key={count} value={count}>{count}</option>)}
            </select></label>
            <label><span>Children</span><select value={room.children.length} onChange={(event) => updateRoom(index, {
              ...room, children: Array.from({ length: Number(event.target.value) }, (_, childIndex) => room.children[childIndex] ?? 0),
            })}>
              {[0, 1, 2, 3, 4].map((count) => <option key={count} value={count}>{count}</option>)}
            </select></label>
            {room.children.map((age, childIndex) => <label key={childIndex}><span>Child {childIndex + 1} age</span>
              <select value={age} onChange={(event) => updateRoom(index, {
                ...room, children: room.children.map((value, itemIndex) => itemIndex === childIndex ? Number(event.target.value) : value),
              })}>
                {Array.from({ length: 18 }, (_, value) => <option key={value} value={value}>{value}</option>)}
              </select></label>)}
          </fieldset>
        ))}
      </> : <>
      <label><span>Adults</span><select aria-label="Adults" value={adults} onChange={(e) => setAdults(e.target.value)}>{[1, 2, 3, 4, 5, 6, 7, 8].map((count) => <option key={count} value={count}>{count} {count === 1 ? "adult" : "adults"}</option>)}</select></label>
      <label><span>Children</span><select aria-label="Children" value={childAges.length} onChange={(e) => setChildCount(Number(e.target.value))}>{[0, 1, 2, 3, 4].map((count) => <option key={count} value={count}>{count} {count === 1 ? "child" : "children"}</option>)}</select></label>
      {childAges.map((age, index) => (
        <label key={index}><span>Child {index + 1} age</span><select aria-label={`Child ${index + 1} age`} value={age} onChange={(e) => setChildAges((current) => current.map((item, itemIndex) => itemIndex === index ? e.target.value : item))}>{Array.from({ length: 18 }, (_, childAge) => <option key={childAge} value={childAge}>{childAge}</option>)}</select></label>
      ))}
      </>}
      <button type="submit"><Search className="h-5 w-5" /> Search premium stays</button>
    </form>
  );
}
