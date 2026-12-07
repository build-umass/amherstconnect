-- Keep Deals tab search consistent with its client-side search: category names
-- are searchable along with titles, descriptions and organizer names.
create or replace function public.deal_feed(
  p_category_slugs text[] default null,
  p_search text default null,
  p_limit integer default 50,
  p_offset integer default 0
)
returns table (
  deal_id uuid,
  title text,
  description text,
  terms text,
  eligibility_note text,
  listing_url text,
  valid_from timestamptz,
  valid_until timestamptz,
  is_active boolean,
  category_id uuid,
  category_name text,
  category_slug text,
  organizer_id uuid,
  organizer_name text,
  venue_id uuid,
  venue_name text,
  address_line_1 text,
  street_address text,
  latitude double precision,
  longitude double precision
)
language sql
stable
set search_path = ''
as $$
  with params as (
    select
      (
        select array_agg(btrim(slug))
        from unnest(p_category_slugs) as slug
        where nullif(btrim(slug), '') is not null
      ) as category_slugs,
      '%' || replace(replace(replace(
        left(btrim(p_search), 100), '\', '\\'), '%', '\%'), '_', '\_') || '%' as search_pattern,
      nullif(btrim(p_search), '') is not null as has_search
  )
  select
    d.id, d.title, d.description, d.terms, d.eligibility_note, d.listing_url,
    d.valid_from, d.valid_until, (d.valid_from <= now()),
    c.id, c.name, c.slug,
    org.id, org.name,
    v.id, v.name, v.address_line_1, d.street_address,
    extensions.st_y(v.coordinates::extensions.geometry),
    extensions.st_x(v.coordinates::extensions.geometry)
  from public.deals d
  join public.categories c on c.id = d.category_id
  join public.organizers org on org.id = d.organizer_id
  left join public.venues v on v.id = d.venue_id
  cross join params p
  where (p.category_slugs is null or c.slug = any(p.category_slugs))
    and (
      not p.has_search
      or d.title ilike p.search_pattern
      or d.description ilike p.search_pattern
      or org.name ilike p.search_pattern
      or c.name ilike p.search_pattern
    )
  order by (d.valid_from <= now()) desc, d.valid_until, d.id
  limit least(greatest(coalesce(p_limit, 50), 1), 100)
  offset greatest(coalesce(p_offset, 0), 0);
$$;
