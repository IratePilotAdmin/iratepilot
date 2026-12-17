"use client";

import { FormEvent, useEffect, useMemo, useState } from "react";
import { Elements, PaymentElement, useElements, useStripe } from "@stripe/react-stripe-js";
import { loadStripe } from "@stripe/stripe-js";

type Checkout = {
  clientSecret: string;
  paymentIntentId: string;
  amount: number;
  currency: string;
};

type CompletedResult = {
  scenario: "multiroom" | "price_change";
  hotelId: number;
  checkIn: string;
  checkOut: string;
  residency: string;
  roomCount: number;
  priceChanged: boolean;
  partnerOrderId: string;
  finalStatus: string;
  cancelled: boolean;
  refunded: boolean;
  evidence: {
    propertyName: string;
    rate: {
      roomName: string | null;
      meal: string | null;
      dailyPrices: string[];
      paymentType: string | null;
      paymentAmount: string | null;
      paymentCurrency: string | null;
      freeCancellationBefore: string | null;
      cancellationPolicyCount: number;
      taxCount: number;
    };
    steps: Array<{
      step: string;
      endpoint: string;
      requestSummary: string;
      responseSummary: string;
    }>;
    safetyNote: string;
  } | null;
};

function CertificationPaymentForm({ checkout, initialScenario }: { checkout: Checkout; initialScenario: "multiroom" | "price_change" }) {
  const stripe = useStripe();
  const elements = useElements();
  const [paymentReady, setPaymentReady] = useState(false);
  const [paymentComplete, setPaymentComplete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [result, setResult] = useState<CompletedResult | null>(null);
  const [scenarioId, setScenarioId] = useState<"multiroom" | "price_change">(initialScenario);

  async function pay(event: FormEvent) {
    event.preventDefault();
    if (!stripe || !elements || !paymentReady) return;
    setBusy(true);
    setMessage("");
    const confirmation = await stripe.confirmPayment({
      elements,
      confirmParams: { return_url: `${window.location.origin}/certification/ratehawk` },
      redirect: "if_required",
    });
    if (confirmation.error) {
      setMessage(confirmation.error.message || "The Stripe test payment was not completed.");
      setBusy(false);
      return;
    }
    if (confirmation.paymentIntent?.status !== "succeeded") {
      setMessage("The Stripe test payment is still processing. No RateHawk booking was started.");
      setBusy(false);
      return;
    }
    setPaymentComplete(true);
    setMessage("Stripe test payment succeeded. No real money was charged.");
    setBusy(false);
  }

  async function runBooking() {
    setBusy(true);
    setMessage("Running the RateHawk sandbox booking, final-status, cancellation, and test refund steps…");
    const response = await fetch("/api/certification/ratehawk/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        paymentIntentId: checkout.paymentIntentId,
        confirmation: "RUN RATEHAWK SANDBOX BOOKING",
        scenarioId,
      }),
    });
    const body = await response.json();
    if (!response.ok) {
      setMessage(body.error || "The RateHawk sandbox workflow could not be completed.");
      setBusy(false);
      return;
    }
    setResult(body.data);
    setMessage(body.message);
    setBusy(false);
  }

  return <div className="grid gap-6">
    <section className="border border-neutral-300 bg-white p-6">
      <span className="section-kicker">Recording scenario</span>
      <h2 className="mt-3 text-2xl">Choose the RateHawk certification order.</h2>
      <div className="mt-5 grid gap-3 md:grid-cols-2">
        <button type="button" disabled={paymentComplete || busy} onClick={() => setScenarioId("multiroom")} className={`border p-4 text-left ${scenarioId === "multiroom" ? "border-black bg-neutral-950 text-white" : "border-neutral-300"}`}>
          <strong className="block">Conrad Los Angeles · 10004834</strong>
          <span className="mt-2 block text-sm leading-6">January 14–16, 2027 · Uzbekistan residency · two rooms · two adults plus child age 0, then two adults plus child age 17.</span>
          <span className="mt-1 block text-sm">Required rate: Junior Suite (smoking, bed type is subject to availability (child meal not included)).</span>
        </button>
        <button type="button" disabled={paymentComplete || busy} onClick={() => setScenarioId("price_change")} className={`border p-4 text-left ${scenarioId === "price_change" ? "border-black bg-neutral-950 text-white" : "border-neutral-300"}`}>
          <strong className="block">Rosa Bell Motel · 8819557</strong>
          <span className="mt-2 block text-sm leading-6">One room · two adults · sandbox price-change tolerance enabled so the recording can show the supplier price-change result.</span>
        </button>
      </div>
    </section>
    <form onSubmit={pay} className="grid gap-5 border border-neutral-300 bg-white p-6">
      <div>
        <span className="section-kicker">Step 1 · Stripe test payment</span>
        <h2 className="mt-3 text-2xl">Verify the website checkout.</h2>
        <p className="mt-2 text-sm leading-6 text-neutral-600">Use Stripe test card <strong>4242 4242 4242 4242</strong>, any future expiry, and any CVC. The ${checkout.amount.toFixed(2)} test charge cannot move real money.</p>
      </div>
      <PaymentElement onReady={() => setPaymentReady(true)} onLoadError={() => setMessage("Stripe’s test payment form could not load.")} />
      <button className="btn-primary" disabled={!stripe || !elements || !paymentReady || busy || paymentComplete}>{paymentComplete ? "Test payment completed" : busy ? "Processing…" : `Pay $${checkout.amount.toFixed(2)} in test mode`}</button>
    </form>

    <section className="border border-neutral-300 bg-white p-6">
      <span className="section-kicker">Step 2 · RateHawk sandbox lifecycle</span>
      <h2 className="mt-3 text-2xl">Confirm and cancel the test booking.</h2>
      <p className="mt-2 text-sm leading-6 text-neutral-600">After the test payment succeeds, this runs RateHawk’s documented sandbox booking flow, polls final status, cancels the confirmed test reservation, and refunds the Stripe test charge.</p>
      <button type="button" className="btn-primary mt-5" disabled={!paymentComplete || busy || Boolean(result)} onClick={runBooking}>{result ? "Sandbox lifecycle completed" : busy ? "Running sandbox lifecycle…" : "Run test booking and cancellation"}</button>
      {result ? <dl className="mt-6 grid gap-3 border-t pt-5 text-sm sm:grid-cols-2">
        <div><dt className="text-neutral-500">Scenario</dt><dd className="font-semibold">{result.scenario === "multiroom" ? "Conrad multiroom" : "Rosa Bell price change"}</dd></div>
        <div><dt className="text-neutral-500">Hotel ID</dt><dd className="font-semibold">{result.hotelId}</dd></div>
        <div><dt className="text-neutral-500">Stay</dt><dd className="font-semibold">{result.checkIn} to {result.checkOut}</dd></div>
        <div><dt className="text-neutral-500">Residency / rooms</dt><dd className="font-semibold">{result.residency.toUpperCase()} · {result.roomCount}</dd></div>
        <div><dt className="text-neutral-500">Price change</dt><dd className="font-semibold">{result.priceChanged ? "Supplier change returned" : "No supplier change"}</dd></div>
        <div><dt className="text-neutral-500">RateHawk order</dt><dd className="break-all font-semibold">{result.partnerOrderId}</dd></div>
        <div><dt className="text-neutral-500">Final status</dt><dd className="font-semibold">{result.finalStatus}</dd></div>
        <div><dt className="text-neutral-500">Cancellation</dt><dd className="font-semibold">{result.cancelled ? "Completed" : "Not completed"}</dd></div>
        <div><dt className="text-neutral-500">Stripe test refund</dt><dd className="font-semibold">{result.refunded ? "Completed" : "Pending"}</dd></div>
      </dl> : null}
    </section>
    {result?.evidence ? <section className="border border-neutral-300 bg-white p-6">
      <span className="section-kicker">Certification evidence</span>
      <h2 className="mt-3 text-2xl">Sanitized RateHawk request and response trace.</h2>
      <p className="mt-2 text-sm leading-6 text-neutral-600">{result.evidence.propertyName} · the values below come from the completed sandbox lifecycle and omit all secrets and personal data.</p>

      <dl className="mt-6 grid gap-3 border-y py-5 text-sm sm:grid-cols-2 lg:grid-cols-3">
        <div><dt className="text-neutral-500">Room name</dt><dd className="font-semibold">{result.evidence.rate.roomName ?? "Not returned"}</dd></div>
        <div><dt className="text-neutral-500">Meal</dt><dd className="font-semibold">{result.evidence.rate.meal ?? "Not returned"}</dd></div>
        <div><dt className="text-neutral-500">Daily prices</dt><dd className="font-semibold">{result.evidence.rate.dailyPrices.length ? result.evidence.rate.dailyPrices.join(" · ") : "Not returned"}</dd></div>
        <div><dt className="text-neutral-500">Payment option</dt><dd className="font-semibold">{[result.evidence.rate.paymentType, result.evidence.rate.paymentAmount, result.evidence.rate.paymentCurrency].filter(Boolean).join(" · ") || "Not returned"}</dd></div>
        <div><dt className="text-neutral-500">Free cancellation before</dt><dd className="font-semibold">{result.evidence.rate.freeCancellationBefore ?? "Not returned"}</dd></div>
        <div><dt className="text-neutral-500">Policy / tax records</dt><dd className="font-semibold">{result.evidence.rate.cancellationPolicyCount} cancellation · {result.evidence.rate.taxCount} tax</dd></div>
      </dl>

      <div className="mt-6 grid gap-4">
        {result.evidence.steps.map((entry, index) => <article key={`${entry.step}-${index}`} className="border border-neutral-200 p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="font-semibold">{index + 1}. {entry.step}</h3>
            <code className="break-all text-xs text-neutral-500">{entry.endpoint}</code>
          </div>
          <p className="mt-3 text-sm leading-6"><strong>Request:</strong> {entry.requestSummary}</p>
          <p className="mt-1 text-sm leading-6"><strong>Response:</strong> {entry.responseSummary}</p>
        </article>)}
      </div>
      <p className="mt-5 border border-amber-200 bg-amber-50 p-4 text-sm leading-6 text-amber-950">{result.evidence.safetyNote}</p>
    </section> : result ? <p className="border border-neutral-300 bg-neutral-50 p-4 text-sm text-neutral-700">This completed result predates the sanitized evidence trace. Run a fresh sandbox scenario to capture the reviewer evidence.</p> : null}
    {message ? <p role="status" className="border border-sky-200 bg-sky-50 p-4 text-sm leading-6 text-sky-950">{message}</p> : null}
  </div>;
}

export function RatehawkCertificationReviewCheckout({ publishableKey, initialScenario }: { publishableKey: string; initialScenario: "multiroom" | "price_change" }) {
  const stripe = useMemo(() => publishableKey.startsWith("pk_test_") ? loadStripe(publishableKey) : null, [publishableKey]);
  const [checkout, setCheckout] = useState<Checkout | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const sessionId = crypto.randomUUID();
    fetch("/api/certification/ratehawk/payment-intent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId }),
    }).then(async (response) => {
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "Certification checkout is unavailable.");
      setCheckout(body);
    }).catch((reason: Error) => setError(reason.message));
  }, []);

  if (!stripe) return <p role="alert" className="border border-red-200 bg-red-50 p-4 text-red-900">Stripe test mode is not configured.</p>;
  if (error) return <p role="alert" className="border border-red-200 bg-red-50 p-4 text-red-900">{error}</p>;
  if (!checkout) return <p role="status" className="border border-neutral-300 bg-white p-6">Preparing Stripe test checkout…</p>;
  return <Elements stripe={stripe} options={{ clientSecret: checkout.clientSecret }}><CertificationPaymentForm checkout={checkout} initialScenario={initialScenario} /></Elements>;
}

