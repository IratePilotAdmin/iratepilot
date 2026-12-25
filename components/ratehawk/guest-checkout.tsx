"use client";

import { useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Elements, PaymentElement, useElements, useStripe } from "@stripe/react-stripe-js";
import { loadStripe } from "@stripe/stripe-js";
import { RatehawkPhotos } from "@/components/ratehawk/hotel-disclosures";
import type { RatehawkGuestOccupancy } from "@/lib/ratehawk/guest-search";
import type { loadRatehawkGuestRates, prebookRatehawkGuestRate } from "@/services/hotel-suppliers/ratehawk-guest-rates.server";

type Rate = Omit<NonNullable<Awaited<ReturnType<typeof loadRatehawkGuestRates>>>["rates"][number], "hash"> & { selection: string | null };
type Quote = Awaited<ReturnType<typeof prebookRatehawkGuestRate>>["quote"];
type ReviewedQuote = { quote: Quote; selection: string; priceChanged: boolean; expiresAt: number };
type Payment = { clientSecret: string; paymentIntentId: string };
type Traveler = { firstName: string; lastName: string };
type Outcome = { status: string; partnerOrderId?: string; confirmedAt?: number; refundStatus?: string };

function isCurrentOffer(offer: ReviewedQuote) {
  return offer.expiresAt > Date.now();
}

function price(amount: number, currency: string) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(amount);
}

function utc(value: string) {
  return new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" })
    .format(new Date(value)) + " UTC";
}

async function request<T>(path: "guest-prebook" | "guest-checkout", payload: object): Promise<T> {
  const response = await fetch("/api/certification/ratehawk/" + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Try again or check this test booking’s status.");
  return result;
}

function PriceDetails({ quote }: { quote: Quote }) {
  return <div className="space-y-1 text-sm">
    <p><strong>{price(quote.amount, quote.currency)}</strong> for the stay</p>
    {quote.taxes.map((tax, index) => <p key={index}>
      {tax.name.replaceAll("_", " ")} · {price(tax.amount, tax.currency)} · {tax.payableAtHotel ? "Payable at the hotel" : "Included in the supplier price"}
    </p>)}
    {quote.freeCancellationUntil && <p>Free cancellation until {utc(quote.freeCancellationUntil)}</p>}
    {quote.cancellationPenalties.map((penalty, index) => <p key={index}>
      {penalty.amount === null ? "Cancellation penalty applies" : "Cancellation penalty " + price(penalty.amount, quote.currency)}
      {penalty.from && " from " + utc(penalty.from)}
      {penalty.until && " until " + utc(penalty.until)}
    </p>)}
  </div>;
}

function GuestPayment({ payment, travelers, quote, roomName }: {
  payment: Payment;
  travelers: Traveler[][];
  quote: Quote;
  roomName: string;
}) {
  const stripe = useStripe();
  const elements = useElements();
  const [paid, setPaid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  async function perform(action: "book" | "status" | "cancel") {
    setBusy(true);
    setMessage(action === "book" ? "Processing your test reservation…" : "");
    try {
      const result = await request<Outcome>("guest-checkout", { action, paymentIntentId: payment.paymentIntentId, guests: travelers });
      setOutcome(result);
      setMessage(result.status === "processing" ? "RateHawk is still processing this reservation. Check its status before making another booking."
        : result.status === "failed" ? "RateHawk reported a failed test booking." : "");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not complete the test action.");
    } finally {
      setBusy(false);
    }
  }

  async function pay(event: FormEvent) {
    event.preventDefault();
    if (!stripe || !elements || busy || paid) return;
    setBusy(true);
    setMessage("");
    try {
      const result = await stripe.confirmPayment({
        elements, redirect: "if_required",
        confirmParams: { return_url: window.location.href },
      });
      if (result.paymentIntent?.status !== "succeeded") {
        setMessage(result.error?.message ?? "The test payment hasn’t been confirmed.");
        return;
      }
      setPaid(true);
      await perform("book");
    } catch {
      setMessage("The Stripe test payment couldn’t be completed.");
    } finally {
      setBusy(false);
    }
  }

  return <section className="card space-y-4 p-6">
    <h2 className="text-2xl">{outcome?.status === "confirmed" ? "Test booking confirmed"
      : outcome?.status === "cancelled" ? "Test booking cancelled" : "Test payment"}</h2>
    <p className="break-words text-lg font-semibold">{roomName}</p>
    <PriceDetails quote={quote} />
    {!paid && <form onSubmit={pay} className="space-y-4">
      <p>Use test card 4242 4242 4242 4242 with a future expiry and any CVC.</p>
      <PaymentElement />
      <button className="btn-primary" disabled={!stripe || !elements || busy}>Pay {price(quote.amount, quote.currency)} in test mode and book</button>
    </form>}
    {outcome?.partnerOrderId && <p>Booking reference {outcome.partnerOrderId}</p>}
    {paid && (!outcome || outcome.status === "processing") && <button type="button" className="btn-secondary"
      disabled={busy} onClick={() => perform("status")}>Check booking status</button>}
    {outcome?.status === "confirmed" && <>
      <p>You can cancel this test booking starting {outcome.confirmedAt ? utc(new Date(outcome.confirmedAt + 30_000).toISOString()) : "30 seconds after confirmation"}.</p>
      <button type="button" className="btn-secondary" disabled={busy} onClick={() => perform("cancel")}>Cancel test booking</button>
    </>}
    {outcome?.refundStatus && <p>Stripe test refund {outcome.refundStatus}</p>}
    {message && <p role="status">{message}</p>}
  </section>;
}

export function RatehawkGuestCheckout({ rates, occupancy, publishableKey, hotelPolicies }: {
  rates: Rate[];
  occupancy: RatehawkGuestOccupancy;
  publishableKey: string;
  hotelPolicies: ReactNode;
}) {
  const stripe = useMemo(() => loadStripe(publishableKey), [publishableKey]);
  const [selection, setSelection] = useState<{ rate: Rate; offer: ReviewedQuote } | null>(null);
  const [payment, setPayment] = useState<Payment | null>(null);
  const [travelers, setTravelers] = useState<Traveler[][]>(() => occupancy.rooms.map(
    (room) => Array.from({ length: room.adults + room.children.length }, () => ({ firstName: "", lastName: "" })),
  ));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const offers = useRef(new Map<string, ReviewedQuote>());
  const selecting = useRef(false);

  async function selectRate(rate: Rate) {
    if (!rate.selection || selecting.current) return;
    setError("");
    const previousOffer = offers.current.get(rate.selection);
    if (previousOffer && isCurrentOffer(previousOffer)) {
      setSelection({ rate, offer: previousOffer });
      return;
    }
    selecting.current = true;
    setBusy(true);
    try {
      const offer = await request<ReviewedQuote>("guest-prebook", { selection: rate.selection });
      offers.current.set(rate.selection, offer);
      setSelection({ rate, offer });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not confirm this rate.");
    } finally {
      selecting.current = false;
      setBusy(false);
    }
  }

  function updateTraveler(roomIndex: number, guestIndex: number, field: keyof Traveler, value: string) {
    setTravelers((current) => current.map((room, ri) => ri !== roomIndex ? room
      : room.map((traveler, gi) => gi === guestIndex ? { ...traveler, [field]: value } : traveler)));
  }

  async function acceptQuote(event: FormEvent) {
    event.preventDefault();
    if (!selection) return;
    setBusy(true);
    setError("");
    try {
      setPayment(await request<Payment>("guest-checkout", { action: "payment", selection: selection.offer.selection }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not prepare test payment.");
    } finally {
      setBusy(false);
    }
  }

  return <div className="space-y-6">
    {!selection ? <>
      <h2 className="text-2xl">Available rates</h2>
      {rates.length === 0 && <p>RateHawk returned no rates for this stay.</p>}
      {rates.map((rate, index) => <article key={index} className="card space-y-3 p-6">
        <h3 className="text-xl">{rate.name}</h3>
        <p>{rate.meal.replaceAll("_", " ")}</p>
        <RatehawkPhotos images={rate.images} name={rate.name} />
        {rate.amenities.length > 0 && <p>{rate.amenities.map((value) => value.replaceAll("-", " ")).join(", ")}</p>}
        {rate.quotes.map((quote, index) => <PriceDetails key={index} quote={quote} />)}
        <button type="button" disabled={busy || !rate.selection} onClick={() => selectRate(rate)} className="btn-primary">
          {busy ? "Checking rate…" : rate.selection ? "Select rate" : "Test payment unavailable for this rate"}
        </button>
      </article>)}
    </> : <>
      {selection.offer.priceChanged && <p role="status">RateHawk updated the price to {price(selection.offer.quote.amount, selection.offer.quote.currency)}. Review the new total before continuing.</p>}
      {payment ? <Elements stripe={stripe} options={{ clientSecret: payment.clientSecret }}>
        <GuestPayment travelers={travelers} payment={payment} quote={selection.offer.quote} roomName={selection.rate.name} />
      </Elements> : <form className="card space-y-5 p-6" onSubmit={acceptQuote}>
        <h2 className="text-2xl">Booking details</h2>
        <p className="break-words text-lg font-semibold">{selection.rate.name}</p>
        <p>{selection.rate.meal.replaceAll("_", " ")}</p>
        <PriceDetails quote={selection.offer.quote} />
        <h3 className="text-xl">Guest names</h3>
        {travelers.map((room, roomIndex) => <fieldset key={roomIndex} className="space-y-2">
          <legend>Room {roomIndex + 1}</legend>
          {room.map((traveler, guestIndex) => {
            const adults = occupancy.rooms[roomIndex].adults;
            const guestLabel = guestIndex < adults ? "Adult " + (guestIndex + 1)
              : "Child age " + occupancy.rooms[roomIndex].children[guestIndex - adults];
            return <div key={guestIndex} className="grid gap-2 sm:grid-cols-2">
              <label className="grid">{guestLabel} first name<input className="border p-2" required maxLength={60} value={traveler.firstName}
                onChange={(event) => updateTraveler(roomIndex, guestIndex, "firstName", event.target.value)} /></label>
              <label className="grid">{guestLabel} last name<input className="border p-2" required maxLength={60} value={traveler.lastName}
                onChange={(event) => updateTraveler(roomIndex, guestIndex, "lastName", event.target.value)} /></label>
            </div>;
          })}
        </fieldset>)}
        <button className="btn-primary" disabled={busy}>Accept {price(selection.offer.quote.amount, selection.offer.quote.currency)} and continue to test payment</button>
        <button type="button" className="btn-secondary ml-2" disabled={busy} onClick={() => { setSelection(null); setError(""); }}>Back to rates</button>
      </form>}
    </>}
    {error && <p role="alert">{error}</p>}
    {hotelPolicies}
  </div>;
}
