import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { SiteFooter } from "@/components/layout/site-footer";
import { SiteHeader } from "@/components/layout/site-header";
import { RatehawkCertificationReviewCheckout } from "@/components/ratehawk/certification-review-checkout";
import { RatehawkCertificationRecordingDetails } from "@/components/ratehawk/certification-recording-details";
import { isRatehawkCertificationReviewer } from "@/lib/ratehawk/certification-review-access";
import { getRatehawkRecordingDetails } from "@/services/hotel-suppliers/ratehawk-certification-runner.server";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "RateHawk Certification Review",
  description: "Authenticated test-only review of iRatePilot's RateHawk sandbox booking lifecycle.",
  robots: { index: false, follow: false },
};

function dateOnly(daysFromNow: number) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + daysFromNow);
  return date.toISOString().slice(0, 10);
}

export default async function RatehawkCertificationReviewPage({ searchParams }: {
  searchParams: Promise<{ scenario?: string; search?: string }>;
}) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect(`/login?next=${encodeURIComponent("/certification/ratehawk")}`);
  if (!isRatehawkCertificationReviewer(user.email)) notFound();
  const query = await searchParams;
  const scenario = query.scenario === "price_change" ? "price_change" : "multiroom";
  const searched = query.search === "1";
  const details = searched ? await getRatehawkRecordingDetails(scenario, process.env).catch(() => null) : null;
  const search = new URLSearchParams({
    destination: "Los Angeles",
    ratehawk: "1",
    citizenship: "uz",
    rooms: JSON.stringify([{ adults: 2, children: [0] }, { adults: 2, children: [17] }]),
    checkIn: dateOnly(42),
    checkOut: dateOnly(44),
    guests: "6",
    childAges: "0,17",
  });

  return <>
    <SiteHeader />
    <main>
      <section className="bg-neutral-950 text-white">
        <div className="container-page py-12 sm:py-16">
          <span className="section-kicker text-neutral-400">RateHawk certification · authenticated reviewer</span>
          <h1 className="mt-4 max-w-4xl text-4xl sm:text-6xl">Review booking, payment, and cancellation without Production traffic.</h1>
          <p className="mt-5 max-w-3xl leading-7 text-neutral-300">This private Preview uses RateHawk sandbox inventory and Stripe test mode only. Every supplier reservation is a certification test and is cancelled during the same workflow. No real card charge or Production booking can be created.</p>
          <Link className="mt-7 inline-flex border border-white/60 px-5 py-3 text-sm font-semibold hover:bg-white hover:text-black" href={`/search?${search.toString()}`}>Open Los Angeles guest booking test</Link>
          <a className="mt-7 inline-flex px-5 py-3 text-sm font-semibold underline" href="/api/certification/ratehawk/conrad-availability" target="_blank" rel="noreferrer">Check Conrad Junior Suite availability</a>
        </div>
      </section>
      <section className="container-page py-10">
        <div className="mb-8 grid gap-px border border-neutral-300 bg-neutral-300 md:grid-cols-3">
          {[
            ["01", "Restricted access", "Only authenticated email addresses on the certification reviewer allowlist can open this page."],
            ["02", "Test payment only", "The server rejects live Stripe keys and the page accepts Stripe test cards only."],
            ["03", "Sandbox booking only", "The workflow uses RateHawk sandbox credentials, confirms a certification reservation, and cancels it."],
          ].map(([number, title, detail]) => <article key={number} className="bg-white p-6"><span className="text-xs font-semibold text-neutral-500">{number}</span><h2 className="mt-4 text-xl">{title}</h2><p className="mt-2 text-sm leading-6 text-neutral-600">{detail}</p></article>)}
        </div>
        <section className="mb-8">
          <h2 className="text-2xl">Search certification inventory</h2>
          <form className="mt-4 flex flex-wrap items-end gap-3" action="/certification/ratehawk">
            <input type="hidden" name="search" value="1" />
            <label className="grid gap-1 text-sm">Recording scenario
              <select name="scenario" defaultValue={scenario} className="border border-neutral-300 p-2">
                <option value="multiroom">Conrad Los Angeles · two rooms</option>
                <option value="price_change">Rosa Bell Motel · price change</option>
              </select>
            </label>
            <button className="btn-primary" type="submit">Search RateHawk</button>
          </form>
          {details && <RatehawkCertificationRecordingDetails details={details} />}
          {searched && !details && <p role="alert" className="mt-4 text-sm">RateHawk could not return the certification search results. Try the search again.</p>}
        </section>
        <RatehawkCertificationReviewCheckout publishableKey={process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY ?? ""} initialScenario={scenario} />
      </section>
    </main>
    <SiteFooter />
  </>;
}

