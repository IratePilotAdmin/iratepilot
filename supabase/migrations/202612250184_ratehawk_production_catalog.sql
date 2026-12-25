begin;

create table public.ratehawk_catalog_imports (
  country_id bigint primary key check (country_id between 1 and 9999999999),
  watermark timestamptz,
  incremental_completed_at timestamptz,
  completed_at timestamptz,
  lease_id uuid,
  lease_until timestamptz,
  started_at timestamptz,
  pending_hids bigint[],
  next_offset integer not null default 0 check (next_offset >= 0)
);

create table public.ratehawk_catalog_hotels (
  country_id bigint not null references public.ratehawk_catalog_imports(country_id),
  hotel_id bigint not null check (hotel_id between 1 and 9999999999),
  region_id bigint,
  distance_to_center double precision,
  active boolean not null,
  content jsonb not null check (jsonb_typeof(content) = 'object'),
  observed_at timestamptz not null,
  primary key (country_id, hotel_id)
);
create index ratehawk_catalog_city_rank on public.ratehawk_catalog_hotels
  (country_id, region_id, distance_to_center, hotel_id) where active;

create table public.ratehawk_city_regions (
  destination text not null check (destination <> '' and destination = lower(btrim(destination))),
  country_id bigint not null references public.ratehawk_catalog_imports(country_id),
  region_id bigint not null check (region_id between 1 and 9999999999),
  primary key (destination, country_id, region_id)
);

create table public.ratehawk_request_slots (
  key_id text not null,
  endpoint text not null,
  reserved_at timestamptz not null
);
create index ratehawk_request_slots_lookup on public.ratehawk_request_slots (key_id, endpoint, reserved_at);
create index ratehawk_request_slots_expiry on public.ratehawk_request_slots (reserved_at);

alter table public.ratehawk_catalog_imports enable row level security;
alter table public.ratehawk_catalog_hotels enable row level security;
alter table public.ratehawk_city_regions enable row level security;
alter table public.ratehawk_request_slots enable row level security;
revoke all on public.ratehawk_catalog_imports, public.ratehawk_catalog_hotels,
  public.ratehawk_city_regions, public.ratehawk_request_slots from public, anon, authenticated;
grant select, insert, update, delete on public.ratehawk_catalog_imports, public.ratehawk_catalog_hotels,
  public.ratehawk_city_regions, public.ratehawk_request_slots to service_role;

create function public.claim_ratehawk_catalog_import(p_country_id bigint, p_lease uuid)
returns setof public.ratehawk_catalog_imports language sql security invoker set search_path = '' as $$
  insert into public.ratehawk_catalog_imports as imports (country_id, lease_id, lease_until)
  values (p_country_id, p_lease, clock_timestamp() + interval '6 minutes')
  on conflict (country_id) do update set lease_id = excluded.lease_id, lease_until = excluded.lease_until
  where (imports.lease_until is null or imports.lease_until <= clock_timestamp())
    and (imports.completed_at is null or imports.pending_hids is not null
      or imports.completed_at <= clock_timestamp() - interval '20 hours')
  returning imports.*;
$$;

-- Commit the content and advance its cursor in the same transaction.
create function public.save_ratehawk_catalog_batch(
  p_country_id bigint, p_lease uuid, p_offset integer, p_hotels jsonb
) returns void language plpgsql security invoker set search_path = '' as $$
declare
  job public.ratehawk_catalog_imports%rowtype;
  expected bigint[];
  received bigint[];
begin
  select * into job from public.ratehawk_catalog_imports
    where country_id = p_country_id and lease_id = p_lease and lease_until > clock_timestamp()
    for update;
  if not found or job.pending_hids is null or job.next_offset <> p_offset
    or jsonb_array_length(p_hotels) not between 1 and 25 then
    raise exception 'Invalid RateHawk catalog batch checkpoint';
  end if;
  select array_agg(hid order by hid) into expected
    from unnest(job.pending_hids[p_offset + 1:p_offset + jsonb_array_length(p_hotels)]) as ids(hid);
  select array_agg(hotel_id order by hotel_id) into received
    from jsonb_to_recordset(p_hotels) as hotels(hotel_id bigint);
  if expected is distinct from received then
    raise exception 'RateHawk catalog batch does not match pending IDs';
  end if;
  insert into public.ratehawk_catalog_hotels as catalog
    (country_id, hotel_id, region_id, distance_to_center, active, content, observed_at)
  select p_country_id, hotel_id, region_id, distance_to_center, active, content, job.started_at
    from jsonb_to_recordset(p_hotels) as hotels(
      hotel_id bigint, region_id bigint, distance_to_center double precision, active boolean, content jsonb
    )
  on conflict (country_id, hotel_id) do update set
    region_id = excluded.region_id, distance_to_center = excluded.distance_to_center,
    active = excluded.active, content = excluded.content, observed_at = excluded.observed_at
  where catalog.observed_at <= excluded.observed_at;
  update public.ratehawk_catalog_imports set next_offset = p_offset + cardinality(received)
    where country_id = p_country_id;
end;
$$;

create function public.complete_ratehawk_catalog_import(p_country_id bigint, p_lease uuid)
returns boolean language sql security invoker set search_path = '' as $$
  with completed as (
    update public.ratehawk_catalog_imports set
      incremental_completed_at = case when watermark is not null then clock_timestamp() end,
      watermark = started_at, completed_at = clock_timestamp(),
      started_at = null, pending_hids = null, next_offset = 0
    where country_id = p_country_id and lease_id = p_lease and lease_until > clock_timestamp()
      and started_at is not null and next_offset = cardinality(pending_hids)
    returning 1
  )
  select exists (select 1 from completed);
$$;

create function public.reserve_ratehawk_request_slot(p_key_id text, p_endpoint text)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare
  budget integer := case p_endpoint
    when 'city_serp' then 150
    when 'filter_values' then 60
    when 'hotel_ids_by_filter' then 60
    when 'hotel_content_by_ids' then 1200
  end;
  cutoff timestamptz;
begin
  if budget is null or p_key_id is null or btrim(p_key_id) = '' then return false; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_key_id || ':' || p_endpoint, 0));
  cutoff := clock_timestamp() - interval '60 seconds';
  delete from public.ratehawk_request_slots where reserved_at <= cutoff
    and key_id = p_key_id and endpoint = p_endpoint;
  if (select count(*) from public.ratehawk_request_slots
    where key_id = p_key_id and endpoint = p_endpoint) >= budget then
    return false;
  end if;
  insert into public.ratehawk_request_slots values (p_key_id, p_endpoint, clock_timestamp());
  return true;
end;
$$;

create function public.ratehawk_city_hotel_ids(p_destination text, p_offset integer)
returns table(hotel_id bigint) language sql stable security invoker set search_path = '' as $$
  select hotel.hotel_id
  from public.ratehawk_catalog_hotels as hotel
  join public.ratehawk_city_regions as mapping using (country_id, region_id)
  join public.ratehawk_catalog_imports as imports using (country_id)
  where mapping.destination = p_destination and hotel.active and imports.incremental_completed_at is not null
  group by hotel.hotel_id
  order by min(hotel.distance_to_center) nulls last, hotel.hotel_id
  offset greatest(p_offset, 0) limit 301;
$$;

revoke all on function public.claim_ratehawk_catalog_import(bigint, uuid),
  public.save_ratehawk_catalog_batch(bigint, uuid, integer, jsonb),
  public.complete_ratehawk_catalog_import(bigint, uuid),
  public.reserve_ratehawk_request_slot(text, text),
  public.ratehawk_city_hotel_ids(text, integer) from public, anon, authenticated;
grant execute on function public.claim_ratehawk_catalog_import(bigint, uuid),
  public.save_ratehawk_catalog_batch(bigint, uuid, integer, jsonb),
  public.complete_ratehawk_catalog_import(bigint, uuid),
  public.reserve_ratehawk_request_slot(text, text),
  public.ratehawk_city_hotel_ids(text, integer) to service_role;

commit;
