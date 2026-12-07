import { getSupabase } from './supabase';
import {
  createFixtureListingRepository,
  type FixtureListingRepository,
  type ListingRepository,
} from './listingRepository';
import { createSupabaseListingRepository } from './supabaseListingRepository';
import { loadMyOrganizerAccess, type OrganizerAccess } from './organizerAccess';
import { requestKeyFromBytes } from './listingForm';

/** Where the Organizer screens read and write listings. `fixture` is in-memory test data for dev builds. */
export type ListingSource = 'supabase' | 'fixture';

let source: ListingSource = 'supabase';
let supabaseRepository: ListingRepository | null = null;
let fixtureRepository: FixtureListingRepository | null = null;

const rpc = (fn: string, args: Record<string, unknown>) => getSupabase().rpc(fn, args);

/** Set before opening an Organizer screen; the screens it opens use the same source. */
export function setListingSource(next: ListingSource): void {
  source = next;
}

export function getListingSource(): ListingSource {
  return source;
}

/** The Organizer tab's listing repository, for the current source. */
export function getListingRepository(): ListingRepository {
  if (source === 'fixture') return getFixtureListingRepository();
  supabaseRepository ??= createSupabaseListingRepository(rpc);
  return supabaseRepository;
}

/** The in-memory test repository, with simulated errors. */
export function getFixtureListingRepository(): FixtureListingRepository {
  fixtureRepository ??= createFixtureListingRepository();
  return fixtureRepository;
}

/** The signed-in account's organizers, newest membership first. */
export function loadOrganizerAccess(): Promise<OrganizerAccess[]> {
  return loadMyOrganizerAccess(rpc);
}

/** A fresh organizer_publications.request_key. */
export function newRequestKey(): string {
  return requestKeyFromBytes(crypto.getRandomValues(new Uint8Array(16)));
}
