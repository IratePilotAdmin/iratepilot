# RateHawk APIR-60245 guest certification

Start on the iRatePilot preview at `/certification/ratehawk` with an approved reviewer login. Open the Los Angeles search, verify each room’s adult and child counts, and open the citizenship list. Use Conrad Los Angeles (10004834), two adults and a child aged 0 in room 1, two adults and a child aged 17 in room 2, Uzbekistan citizenship, and a check-in at least 42 days away.

1. Open Conrad from the search results. Capture hotel policies and the rates, room photos, amenities, meal options, taxes, and cancellation terms.
2. Choose the rate. Capture the rechecked total and accept it before entering test payment. Use authorized test traveler names and enter the adult travelers in both rooms.
3. Complete the Stripe test payment. Check for a RateHawk booking reference and confirmed supplier status.
4. After at least 30 seconds, cancel with the guest’s cancellation button. Capture the supplier cancellation and Stripe test refund status.
5. Repeat rate selection with Rosa Bell Motel if ETG requests evidence of a price increase. Stop at the price confirmation unless a new booking is needed.

Use the guest flow for certification evidence. The preset scenarios support internal diagnostics. This test path requires a private reviewer account, RateHawk test credentials, and Stripe test keys.

## Responses to verify before replying to ETG

| Point | Implementation or remaining decision |
| --- | --- |
| 1. Test access | The preview links the marketplace search to hotel rates, guest details, payment, confirmation, and guest cancellation. Run and capture the full path. Verify that the reviewer can enter through iRatePilot and check Vercel preview access separately. |
| 2. Product | The preview uses the marketplace search and a gated RateHawk property and checkout path in iRatePilot. Public RateHawk inventory remains behind the production launch gate. |
| 3. IP whitelist | Confirm the deployed function regions in Vercel Networking, provision Static IPs if needed, and verify outbound traffic after redeploy. Collect every configured region’s assigned address. The existing production RateHawk caller is the Node server function used by the admin search smoke test. Re-audit once production booking and content jobs are implemented. |
| 4. Live limits | Confirm that launch can start at ETG’s default 10 hotel-page and 30 prebook requests per minute. Production still needs shared enforcement and monitoring before launching. |
| 5. Workflow | Capture hotel-ID SERP, one hotel-page call, prebook using the chosen `book_hash`, supplier booking form using the returned prebook hash, finish, and final status. |
| 6. Static content | Preview caches certification hotel information for one day. Production content ingestion and the daily incremental Content API update are still open. |
| 7. Hotel information | The preview shows all 14 policy categories and extra information on the hotel and throughout checkout. Confirm against actual Conrad data. |
| 8. Room information | The preview matches all `rg_ext` fields and uses matched room-group photos and amenities with rate amenities. Unmatched rates retain the supplier room name and rate amenities. |
| 9. Match hash | The selected `book_hash` goes directly to prebook. An expired or unavailable rate requires a fresh search and selection. |
| 10. Prebook | Prebook runs when the guest selects a rate. The guest sees and accepts the returned test total before payment. A changed supplier deposit at booking form stops finish. |
| 11. Children | Capture the age selectors set to 0 and 17 and verify each age reaches the correct supplier room. |
| 12. Multiroom | Capture both rooms and the entered traveler names. The test payment is based on the supplier stay quote. Verify the test data approved for recording with ETG. |
| 13. Taxes | Supplier taxes marked excluded appear as payable at the hotel on rates, checkout, and confirmation. Verify Conrad’s tax names, amounts, and currencies. |
| 14. Cancellation terms | The preview shows supplier deadlines in UTC on rates, checkout, and confirmation. Verify a real deadline in the test. |
| 15. Citizenship | Capture Uzbekistan in the passport-country selector and verify that the supplier received `uz`. |
| 16. Commission | Production decision remains open between a markup on net prices and ETG’s gross display model. The preview uses a Stripe test payment for the supplier deposit. |
| 17. Errors and statuses | Booking Finish HTTP 5xx continues to final-status polling on the same order. An unconfirmed order stays processing at the cutoff. |
| 18. Confirmation emails | The test integration still uses its certification contact. Confirm the business phone and notification behavior before launch. |
| 19. Cancellation | The guest flow leaves a confirmed reservation available for guest cancellation. The server requires at least 30 seconds and records supplier cancellation before refunding the Stripe test payment. |

Production key issuance and a production smoke test follow ETG approval. Confirm how to submit the evidence and assigned IPs in APIR-60245 after the preview run.

## December 25 certification follow-up

These item numbers follow the ETG reply in APIR-60245.

| ETG item | Response and launch dependency |
| --- | --- |
| 3. City search | Los Angeles will resolve to the mapped city in our imported catalog. We will rank eligible RateHawk hotel IDs for the requested area, send the first batch of up to 300 IDs to `/search/serp/hotels/`, and use subsequent batches as guests page or broaden their search. A shared per-key request budget will cap traffic at the supplier limit (default 150 requests/minute). The two fixed IDs are for certification. Production catalog search and request-budget verification remain pending. |
| 4. Static content | Initial import and validation are a pre-launch dependency. Import approved launch-market hotels and store their content locally before enabling city search. Run a daily `hotel_ids_by_filter(updated_since)` job with a filtered ID list and batched `hotel_content_by_ids` fetches for changes, including deletions or closures when indicated. Upsert idempotently and advance the saved successful watermark only after the whole run completes. Validate the initial import and one incremental run before enabling production traffic. Hotel pages will read stored content and request live rates separately, without a per-page `/hotel/info/` call. Calendar timing depends on authorized content access, the launch-market scope and the measured first import. |
| 13. Final price | The $800 walkthrough used the supplier net amount and zero commission. The production display model is a commercial decision. Record the agreed model and validate the displayed and charged guest totals before launch. |
| 14. Room name | The guest booking form, test payment and booking result render the same selected supplier room name shown on the hotel page. Test with the full Conrad Junior Suite name including the smoking, bed-type and child-meal qualifiers. |
| 15. Errors and statuses | Supplier accepted the behavior. See the updated Booking Finish checklist row below. |
| 16. Booking contact | Send a verified, staffed iRatePilot booking-team number in `user.phone` in production. The example number remains limited to certification. Confirm the staffed number before launch. |

### Booking Finish error checklist

| Endpoint | Response | Guest status and handling |
| --- | --- | --- |
| `/hotel/order/booking/finish/` | HTTP 5xx | Show **Processing** and poll `/hotel/order/booking/finish/status/` with the same `partner_order_id` until a final supplier status or the polling cutoff. At the cutoff, keep unresolved orders in Processing for reconciliation. Do not resubmit Booking Finish or create a duplicate order. |

### Catalog and city search operations

1. Apply the catalog migration. After ETG authorizes Content API access, configure `HOTEL_INVENTORY_RATEHAWK_CONTENT_KEY_ID`, `HOTEL_INVENTORY_RATEHAWK_CONTENT_API_KEY` and `HOTEL_INVENTORY_RATEHAWK_CONTENT_COUNTRY_IDS` (comma-separated ETG country IDs for the approved launch markets). Set `HOTEL_INVENTORY_RATEHAWK_CONTENT_AUTHORIZED=true` only after that authorization. Content access can be configured before certification and cannot activate live search.
2. Vercel invokes `GET /api/cron/ratehawk-catalog` daily at 07:00 UTC with `CRON_SECRET`. The same authenticated route can continue a long initial run between scheduled jobs. A separate lease and progress record per country prevent overlapping writes. Filter values are checked before discovery. Each saved batch advances its cursor atomically. The successful watermark advances only after the last batch. Explicitly closed or deleted hotels become inactive. Unexpected omissions stop the batch for reconciliation.
3. After the import, use `ratehawk_catalog_hotels.content->'region'` to verify ETG region IDs, then add the approved destination aliases and their country/region pairs to `ratehawk_city_regions`. Store aliases lowercase with spaces normalized, for example `los angeles` and `los angeles, ca` when both point to the verified city mapping. The lookup includes active properties only after the initial import and one incremental pass for that country. It ranks by distance to center with HID as the stable tie-breaker, and requests up to 300 HIDs per page.
4. The production smoke route and city availability check share the database-enforced 150-per-minute rolling SERP budget per key. Content calls have separate endpoint budgets. The admin-only city availability check is at `POST /api/admin/integrations/inventory/ratehawk/city-search`. It returns counts. It requires `HOTEL_INVENTORY_RATEHAWK_LIVE_SEARCH_ENABLED=true`, the certification approval flag and production credentials. Public hotel search remains disconnected pending certification, agreed pricing and rollout verification.

On December 25, ETG confirmed the city search plan, the full room name, and the Booking Finish 5xx behavior. Before issuing a production key, ETG wants the Content API flow integrated and a fresh test booking that calls hotel-page and prebook once for the same selection. ETG will follow up on Content API access and commercial terms.
