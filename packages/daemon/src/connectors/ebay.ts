import type { CredentialTest } from '@dot/shared';
import { registerSecret } from '../core/vault.js';
import { errMsg, stripHtml, truncate } from '../core/util.js';

/**
 * eBay's official Browse API: search listings and read one listing. Read-only — it can't buy, bid or message anyone.
 * Uses an application token (client-credentials grant) from the user's own eBay developer keys,
 * EBAY_CLIENT_ID (App ID) and EBAY_CLIENT_SECRET (Cert ID), saved in Connections.
 */

const API = 'https://api.ebay.com';
const SCOPE = 'https://api.ebay.com/oauth/api_scope';

export const MARKETS: Record<string, { currency: string; country: string }> = {
  EBAY_US: { currency: 'USD', country: 'US' },
  EBAY_CA: { currency: 'CAD', country: 'CA' },
  EBAY_GB: { currency: 'GBP', country: 'GB' },
  EBAY_AU: { currency: 'AUD', country: 'AU' },
  EBAY_DE: { currency: 'EUR', country: 'DE' },
  EBAY_FR: { currency: 'EUR', country: 'FR' },
  EBAY_IT: { currency: 'EUR', country: 'IT' },
  EBAY_ES: { currency: 'EUR', country: 'ES' },
  EBAY_IE: { currency: 'EUR', country: 'IE' },
  EBAY_NL: { currency: 'EUR', country: 'NL' },
  EBAY_AT: { currency: 'EUR', country: 'AT' },
  EBAY_CH: { currency: 'CHF', country: 'CH' },
  EBAY_PL: { currency: 'PLN', country: 'PL' },
};

export const ebayConfigured = () => !!(process.env.EBAY_CLIENT_ID?.trim() && process.env.EBAY_CLIENT_SECRET?.trim());

/** Sandbox keys only see eBay's fake test listings. */
export const isSandboxKey = (v: string) => /(^|-)SBX-/i.test(v.trim());

class EbayError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly errorId?: number,
  ) {
    super(message);
  }
}

// ─── app token ──────────────────────────────────────────────────────────────

let cached: { keys: string; token: string; expires: number } | null = null;
let pending: { keys: string; p: Promise<string> } | null = null;

function keys() {
  const id = process.env.EBAY_CLIENT_ID?.trim() ?? '';
  const secret = process.env.EBAY_CLIENT_SECRET?.trim() ?? '';
  if (!id || !secret) throw new EbayError('eBay isn’t connected. Add your eBay keys in Connections → eBay.', 409);
  if (isSandboxKey(id) || isSandboxKey(secret)) throw new EbayError('These are eBay Sandbox keys, which only see test listings. Use the Production App ID and Cert ID.', 400);
  return { id, secret, both: `${id}:${secret}` };
}

async function appToken(): Promise<string> {
  const k = keys();
  if (cached && cached.keys === k.both && cached.expires > Date.now() + 60_000) return cached.token;
  if (pending?.keys === k.both) return pending.p;
  const p = (async () => {
    const res = await fetch(`${API}/identity/v1/oauth2/token`, {
      method: 'POST',
      headers: { authorization: `Basic ${Buffer.from(k.both).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', scope: SCOPE }),
      signal: AbortSignal.timeout(15_000),
    });
    const j = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number; error?: string; error_description?: string } | null;
    if (!res.ok || !j?.access_token) {
      if (res.status === 401 || j?.error === 'invalid_client')
        throw new EbayError('eBay rejected the keys. Check that you pasted the Production App ID (Client ID) and Cert ID (Client Secret).', 401);
      throw new EbayError(`eBay sign-in failed (HTTP ${res.status})${j?.error_description ? `: ${truncate(j.error_description, 160)}` : ''}.`, res.status);
    }
    registerSecret(j.access_token);
    cached = { keys: k.both, token: j.access_token, expires: Date.now() + (j.expires_in ?? 7200) * 1000 };
    return j.access_token;
  })().finally(() => {
    if (pending?.p === p) pending = null;
  });
  pending = { keys: k.both, p };
  return p;
}

interface EbayErrorBody {
  errors?: Array<{ errorId?: number; message?: string; longMessage?: string }>;
}

async function call<T>(path: string, opts: { market: string; zip?: string; signal?: AbortSignal }): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const token = await appToken();
    const m = MARKETS[opts.market] ?? MARKETS.EBAY_US!;
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, 'x-ebay-c-marketplace-id': opts.market, accept: 'application/json' };
    // Shipping estimates for "calculated" shipping need to know where it's going.
    if (opts.zip) headers['x-ebay-c-enduserctx'] = `contextualLocation=${encodeURIComponent(`country=${m.country},zip=${opts.zip}`)}`;
    const signal = opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000);
    const res = await fetch(`${API}${path}`, { headers, signal });
    if (res.ok) return (await res.json()) as T;
    const body = (await res.json().catch(() => null)) as EbayErrorBody | null;
    const first = body?.errors?.[0];
    if (res.status === 401 && attempt === 0) {
      cached = null; // token expired or revoked: get a new one once
      continue;
    }
    if (res.status === 429) throw new EbayError('eBay’s daily search limit for these keys is used up. It resets tomorrow.', 429);
    if (res.status === 403) throw new EbayError('eBay says these keys can’t use the Browse API. Check the keyset is Production and the app is active on developer.ebay.com.', 403, first?.errorId);
    throw new EbayError(`eBay: ${truncate(first?.longMessage || first?.message || `HTTP ${res.status}`, 240)}`, res.status, first?.errorId);
  }
}

// ─── search ─────────────────────────────────────────────────────────────────

interface Amount {
  value?: string;
  currency?: string;
}
const amount = (a?: Amount | null) => {
  const n = a?.value != null ? Number(a.value) : NaN;
  return Number.isFinite(n) ? n : null;
};

interface RawShipping {
  shippingCostType?: string;
  shippingCost?: Amount;
  shippingServiceCode?: string;
  minEstimatedDeliveryDate?: string;
  maxEstimatedDeliveryDate?: string;
}

interface RawSummary {
  itemId: string;
  legacyItemId?: string;
  title?: string;
  price?: Amount;
  currentBidPrice?: Amount;
  bidCount?: number;
  buyingOptions?: string[];
  condition?: string;
  itemWebUrl?: string;
  itemEndDate?: string;
  seller?: { username?: string; feedbackPercentage?: string; feedbackScore?: number };
  shippingOptions?: RawShipping[];
  itemLocation?: { city?: string; stateOrProvince?: string; country?: string; postalCode?: string };
  image?: { imageUrl?: string };
}

export interface EbayListing {
  id: string;
  title: string;
  price: number | null;
  currency: string;
  /** null when eBay doesn't know yet (calculated shipping without a ZIP code). */
  shipping: number | null;
  total: number | null;
  condition: string | null;
  buyItNow: boolean;
  auction: boolean;
  bestOffer: boolean;
  bids: number | null;
  endsAt: string | null;
  url: string;
  seller: string | null;
  feedbackPercent: number | null;
  feedbackScore: number | null;
  location: string | null;
  imageUrl: string | null;
}

export interface EbaySearchInput {
  query: string;
  buyItNow?: boolean;
  auction?: boolean;
  condition?: 'any' | 'new' | 'used' | 'refurbished' | 'for_parts';
  minPrice?: number;
  maxPrice?: number;
  sort?: 'best_match' | 'price' | 'price_desc' | 'newest' | 'ending_soonest';
  limit?: number;
  categoryId?: string;
  marketplace?: string;
  zip?: string;
  signal?: AbortSignal;
}

export interface EbaySearchResult {
  marketplace: string;
  currency: string;
  total: number;
  items: EbayListing[];
  categories: Array<{ id: string; name: string; count: number }>;
  dominantCategoryId: string | null;
  filters: string[];
}

const legacyId = (s: RawSummary) => s.legacyItemId ?? s.itemId.split('|')[1] ?? null;

/** eBay's links carry long tracking strings; the plain /itm/<number> address opens the same listing. */
function cleanUrl(raw: string | undefined, legacy: string | null): string {
  try {
    const u = new URL(raw ?? '');
    if (legacy && /^\d+$/.test(legacy)) return `${u.origin}/itm/${legacy}`;
    return `${u.origin}${u.pathname}`;
  } catch {
    return legacy ? `https://www.ebay.com/itm/${legacy}` : '';
  }
}

function shippingOf(opts: RawShipping[] | undefined): number | null {
  const o = opts?.[0];
  if (!o) return null;
  return amount(o.shippingCost);
}

function listing(s: RawSummary, currency: string): EbayListing {
  const options = s.buyingOptions ?? [];
  const auction = options.includes('AUCTION');
  const price = amount(auction && s.currentBidPrice ? s.currentBidPrice : s.price) ?? amount(s.price);
  const shipping = shippingOf(s.shippingOptions);
  const loc = s.itemLocation;
  const legacy = legacyId(s);
  return {
    id: s.itemId,
    title: s.title ?? '(no title)',
    price,
    currency: (auction ? s.currentBidPrice?.currency : s.price?.currency) ?? s.price?.currency ?? currency,
    shipping,
    total: price != null && shipping != null ? Math.round((price + shipping) * 100) / 100 : null,
    condition: s.condition ?? null,
    buyItNow: options.includes('FIXED_PRICE'),
    auction,
    bestOffer: options.includes('BEST_OFFER'),
    bids: typeof s.bidCount === 'number' ? s.bidCount : null,
    endsAt: s.itemEndDate ?? null,
    url: cleanUrl(s.itemWebUrl, legacy),
    seller: s.seller?.username ?? null,
    feedbackPercent: s.seller?.feedbackPercentage != null && Number.isFinite(Number(s.seller.feedbackPercentage)) ? Number(s.seller.feedbackPercentage) : null,
    feedbackScore: typeof s.seller?.feedbackScore === 'number' ? s.seller.feedbackScore : null,
    location: loc ? [loc.city, loc.stateOrProvince, loc.country].filter(Boolean).join(', ') || null : null,
    imageUrl: s.image?.imageUrl ?? null,
  };
}

const CONDITION_FILTER: Record<string, string> = {
  new: 'conditions:{NEW}',
  used: 'conditions:{USED}',
  refurbished: 'conditionIds:{2000|2010|2020|2030|2500}',
  for_parts: 'conditionIds:{7000}',
};
const SORT: Record<string, string | null> = { best_match: null, price: 'price', price_desc: '-price', newest: 'newlyListed', ending_soonest: 'endingSoonest' };

const ZIP = /^[A-Za-z0-9][A-Za-z0-9 -]{1,9}$/;

export async function ebaySearch(input: EbaySearchInput): Promise<EbaySearchResult> {
  const query = input.query.replace(/\s+/g, ' ').trim();
  if (!query && !input.categoryId) throw new EbayError('Give a search phrase.', 400);
  const marketplace = (input.marketplace ?? 'EBAY_US').toUpperCase();
  const market = MARKETS[marketplace];
  if (!market) throw new EbayError(`Unknown eBay site ${marketplace}. Use one of ${Object.keys(MARKETS).join(', ')}.`, 400);
  const filters: string[] = [];
  const shown: string[] = [];
  if (input.buyItNow && !input.auction) {
    filters.push('buyingOptions:{FIXED_PRICE}');
    shown.push('Buy It Now');
  } else if (input.auction && !input.buyItNow) {
    filters.push('buyingOptions:{AUCTION}');
    shown.push('auctions');
  }
  const cond = input.condition && input.condition !== 'any' ? CONDITION_FILTER[input.condition] : undefined;
  if (cond) {
    filters.push(cond);
    shown.push(input.condition!.replace('_', ' '));
  }
  const min = input.minPrice != null && input.minPrice > 0 ? input.minPrice : null;
  const max = input.maxPrice != null && input.maxPrice > 0 ? input.maxPrice : null;
  if (min != null && max != null && min > max) throw new EbayError('The lowest price is above the highest price.', 400);
  if (min != null || max != null) {
    filters.push(`price:[${min ?? ''}..${max ?? ''}]`, `priceCurrency:${market.currency}`);
    shown.push(min != null && max != null ? `${min}–${max} ${market.currency}` : min != null ? `from ${min} ${market.currency}` : `up to ${max} ${market.currency}`);
  }
  // Only listings that ship to the user's country.
  filters.push(`deliveryCountry:${market.country}`);
  const zip = input.zip?.trim();
  if (zip && !ZIP.test(zip)) throw new EbayError('That ZIP / postcode doesn’t look right.', 400);
  const categoryId = input.categoryId?.trim();
  if (categoryId && !/^\d{1,9}$/.test(categoryId)) throw new EbayError('category_id is an eBay category number, e.g. 27386.', 400);
  const sort = SORT[input.sort ?? 'best_match'] ?? null;
  const limit = Math.max(1, Math.min(50, Math.round(input.limit ?? 20)));

  const params = new URLSearchParams({ limit: String(limit), fieldgroups: 'MATCHING_ITEMS,CATEGORY_REFINEMENTS' });
  if (query) params.set('q', query.slice(0, 100));
  if (categoryId) params.set('category_ids', categoryId);
  if (sort) params.set('sort', sort);
  params.set('filter', filters.join(','));
  const j = await call<{
    total?: number;
    itemSummaries?: RawSummary[];
    refinement?: { dominantCategoryId?: string; categoryDistributions?: Array<{ categoryId?: string; categoryName?: string; matchCount?: number }> };
  }>(`/buy/browse/v1/item_summary/search?${params}`, { market: marketplace, zip, signal: input.signal });

  let items = (j.itemSummaries ?? []).map((s) => listing(s, market.currency));
  // "Cheapest" means what you pay: price plus shipping. Unknown shipping sorts by price alone.
  if (input.sort === 'price') items = items.map((x, i) => ({ x, i })).sort((a, b) => (a.x.total ?? a.x.price ?? Infinity) - (b.x.total ?? b.x.price ?? Infinity) || a.i - b.i).map((e) => e.x);
  const categories = (j.refinement?.categoryDistributions ?? [])
    .filter((c) => c.categoryId)
    .map((c) => ({ id: c.categoryId!, name: c.categoryName ?? c.categoryId!, count: c.matchCount ?? 0 }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 6);
  return {
    marketplace,
    currency: market.currency,
    total: j.total ?? items.length,
    items,
    categories,
    dominantCategoryId: j.refinement?.dominantCategoryId ?? null,
    filters: shown,
  };
}

// ─── one listing ────────────────────────────────────────────────────────────

interface RawItem extends RawSummary {
  conditionDescription?: string;
  shortDescription?: string;
  description?: string;
  categoryPath?: string;
  brand?: string;
  localizedAspects?: Array<{ name?: string; value?: string }>;
  estimatedAvailabilities?: Array<{ estimatedAvailabilityStatus?: string; estimatedAvailableQuantity?: number; estimatedSoldQuantity?: number }>;
  returnTerms?: { returnsAccepted?: boolean; returnPeriod?: { value?: number; unit?: string }; returnShippingCostPayer?: string };
  shippingOptions?: RawShipping[];
  minimumPriceToBid?: Amount;
  topRatedBuyingExperience?: boolean;
}

export interface EbayItemDetail {
  listing: EbayListing;
  conditionNote: string | null;
  category: string | null;
  available: string | null;
  sold: number | null;
  returns: string;
  shippingOptions: Array<{ cost: number | null; type: string | null; service: string | null; arrives: string | null }>;
  specifics: Array<{ name: string; value: string }>;
  description: string;
  variations: Array<{ title: string; price: number | null; available: string | null; url: string }>;
}

/** eBay's own sites only ("ebay.com.evil.example" is not one). */
const EBAY_HOST = /(^|\.)ebay\.(com|ca|co\.uk|com\.au|de|fr|it|es|ie|nl|at|ch|pl|be|com\.hk|com\.sg|com\.my|ph|in)$/i;

/** An item number, an eBay listing URL, or a Browse API id ("v1|123…|0"). */
export function parseItemRef(raw: string): { legacy?: string; restId?: string } {
  const t = raw.trim();
  if (/^v1\|\d+\|\d+$/.test(t)) return { restId: t };
  if (/^\d{9,15}$/.test(t)) return { legacy: t };
  try {
    const u = new URL(t);
    if (!EBAY_HOST.test(u.hostname)) throw new Error('not ebay');
    const m = u.pathname.match(/\/itm\/(?:[^/]+\/)?(\d{9,15})(?:[/?]|$)/) ?? u.pathname.match(/\/(\d{9,15})(?:[/?]|$)/);
    if (m) return { legacy: m[1] };
  } catch {
    /* fall through */
  }
  throw new EbayError('Give an eBay item number or a listing link (ebay.com/itm/…).', 400);
}

function detail(raw: RawItem, currency: string): Omit<EbayItemDetail, 'variations'> {
  const avail = raw.estimatedAvailabilities?.[0];
  const r = raw.returnTerms;
  const returns = !r
    ? 'Not stated'
    : r.returnsAccepted === false
      ? 'No returns'
      : `Returns accepted${r.returnPeriod?.value ? ` within ${r.returnPeriod.value} ${String(r.returnPeriod.unit ?? 'days').toLowerCase()}` : ''}${
          r.returnShippingCostPayer ? ` (${r.returnShippingCostPayer === 'BUYER' ? 'buyer' : 'seller'} pays return shipping)` : ''
        }`;
  const text = raw.description ? stripHtml(raw.description) : (raw.shortDescription ?? '');
  return {
    listing: listing(raw, currency),
    conditionNote: raw.conditionDescription ?? null,
    category: raw.categoryPath?.replace(/\|/g, ' › ') ?? null,
    available: avail ? `${avail.estimatedAvailabilityStatus === 'OUT_OF_STOCK' ? 'Out of stock' : avail.estimatedAvailabilityStatus === 'LIMITED_STOCK' ? 'Limited stock' : 'In stock'}${avail.estimatedAvailableQuantity != null ? ` (${avail.estimatedAvailableQuantity} left)` : ''}` : null,
    sold: avail?.estimatedSoldQuantity ?? null,
    returns,
    shippingOptions: (raw.shippingOptions ?? []).slice(0, 5).map((o) => ({
      cost: amount(o.shippingCost),
      type: o.shippingCostType ?? null,
      service: o.shippingServiceCode ?? null,
      arrives: o.minEstimatedDeliveryDate || o.maxEstimatedDeliveryDate ? [o.minEstimatedDeliveryDate, o.maxEstimatedDeliveryDate].filter(Boolean).map((d) => d!.slice(0, 10)).join(' – ') : null,
    })),
    specifics: (raw.localizedAspects ?? []).filter((a) => a.name && a.value).slice(0, 25).map((a) => ({ name: a.name!, value: truncate(a.value!, 120) })),
    description: truncate(text.trim(), 3000),
  };
}

/** Item groups are listings with options (size, color …): eBay answers error 11006 for the listing itself. */
const ITEM_GROUP = 11006;

export async function ebayItem(ref: string, opts: { marketplace?: string; zip?: string; signal?: AbortSignal } = {}): Promise<EbayItemDetail> {
  const marketplace = (opts.marketplace ?? 'EBAY_US').toUpperCase();
  const market = MARKETS[marketplace];
  if (!market) throw new EbayError(`Unknown eBay site ${marketplace}.`, 400);
  const zip = opts.zip?.trim();
  if (zip && !ZIP.test(zip)) throw new EbayError('That ZIP / postcode doesn’t look right.', 400);
  const { legacy, restId } = parseItemRef(ref);
  const o = { market: marketplace, zip, signal: opts.signal };
  try {
    const raw = await call<RawItem>(
      restId ? `/buy/browse/v1/item/${encodeURIComponent(restId)}` : `/buy/browse/v1/item/get_item_by_legacy_id?${new URLSearchParams({ legacy_item_id: legacy! })}`,
      o,
    );
    return { ...detail(raw, market.currency), variations: [] };
  } catch (e) {
    if (!(e instanceof EbayError) || e.errorId !== ITEM_GROUP || !legacy) throw e;
    const group = await call<{ items?: RawItem[] }>(`/buy/browse/v1/item/get_items_by_item_group?${new URLSearchParams({ item_group_id: legacy })}`, o);
    const items = group.items ?? [];
    if (!items.length) throw new EbayError('eBay returned no options for that listing.', 404);
    // What every option shares (brand, model …) is an item specific; what differs (size, color …) names the option.
    const same = (a: { name?: string; value?: string }, b: { name?: string; value?: string }) => a.name === b.name && a.value === b.value;
    const shared = (items[0]!.localizedAspects ?? []).filter((a) => items.every((it) => (it.localizedAspects ?? []).some((b) => same(a, b))));
    const first = detail({ ...items[0]!, localizedAspects: shared }, market.currency);
    const variations = items.slice(0, 40).map((it) => {
      const l = listing(it, market.currency);
      const opts = (it.localizedAspects ?? []).filter((a) => a.name && a.value && !shared.some((s) => same(s, a)));
      const avail = it.estimatedAvailabilities?.[0];
      return {
        title: opts.map((a) => `${a.name}: ${a.value}`).join(', ') || l.title,
        price: l.price,
        available: avail?.estimatedAvailabilityStatus === 'OUT_OF_STOCK' ? 'Out of stock' : avail?.estimatedAvailableQuantity != null ? `${avail.estimatedAvailableQuantity} left` : null,
        url: l.url,
      };
    });
    return { ...first, listing: { ...first.listing, url: cleanUrl(items[0]!.itemWebUrl, legacy) }, variations };
  }
}

// ─── connection check ───────────────────────────────────────────────────────

/** Used by Connections: get a token and run a one-result search, so "Connected" means search really works. */
export async function ebayCheck(): Promise<CredentialTest> {
  if (!process.env.EBAY_CLIENT_ID?.trim()) return { ok: false, message: 'Now add the App ID (Client ID)' };
  if (!process.env.EBAY_CLIENT_SECRET?.trim()) return { ok: false, message: 'Now add the Cert ID (Client Secret)' };
  try {
    cached = null;
    const r = await ebaySearch({ query: 'phone', limit: 1 });
    return { ok: true, message: `Connected — eBay search works (${r.total.toLocaleString()} listings for “phone”)` };
  } catch (e) {
    return { ok: false, message: errMsg(e) };
  }
}
