import crypto from 'node:crypto';

const DEFAULT_SQUARE_VERSION = '2026-01-22';
const SQUARE_ENVIRONMENTS = new Set(['sandbox', 'production']);
const SQUARE_IDEMPOTENCY_KEY_MAX_LENGTH = 45;

export function hasSquareConfig(config = {}) {
  try {
    validateSquareCheckoutConfig(config);
    return true;
  } catch {
    return false;
  }
}

export function validateSquareCheckoutConfig(config = {}) {
  const errors = [];
  const accessToken = readSquareValue(config, 'accessToken');
  const applicationId = readSquareValue(config, 'applicationId');
  const locationId = readSquareValue(config, 'locationId');
  const squareEnvironment = readSquareValue(config, 'environment') || 'sandbox';
  const checkoutSurface = readSquareValue(config, 'checkoutSurface') || 'web-payments';
  const nodeEnv = readSquareValue(config, 'nodeEnv');

  if (!accessToken) errors.push('Square access token is required');
  if (checkoutSurface !== 'payment-link' && !applicationId) errors.push('Square application ID is required');
  if (!locationId) errors.push('Square location ID is required');
  if (!SQUARE_ENVIRONMENTS.has(squareEnvironment)) {
    errors.push('Square environment must be "sandbox" or "production"');
  }
  if (nodeEnv === 'production' && squareEnvironment !== 'production') {
    errors.push('Square environment must be production when the platform is running in production');
  }

  if (errors.length > 0) {
    throw new Error(`Square checkout is not configured: ${errors.join('; ')}.`);
  }

  return {
    accessToken,
    applicationId,
    locationId,
    squareEnvironment,
    checkoutSurface,
  };
}

export async function squareRequest(path, {
  method = 'GET',
  body,
  env = {},
  fetchImpl = globalThis.fetch,
} = {}) {
  const accessToken = readSquareValue(env, 'accessToken');
  const squareEnvironment = readSquareValue(env, 'environment') || 'sandbox';
  const nodeEnv = readSquareValue(env, 'nodeEnv');
  if (!accessToken) {
    throw new Error('Square access token is not configured.');
  }

  if (!SQUARE_ENVIRONMENTS.has(squareEnvironment)) {
    throw new Error('Square environment must be "sandbox" or "production".');
  }
  if (nodeEnv === 'production' && squareEnvironment !== 'production') {
    throw new Error('Square environment must be production when the platform is running in production.');
  }

  const baseUrl = squareEnvironment === 'production'
    ? 'https://connect.squareup.com'
    : 'https://connect.squareupsandbox.com';

  const response = await fetchImpl(`${baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'Square-Version': readSquareValue(env, 'apiVersion') || DEFAULT_SQUARE_VERSION,
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data.errors?.[0]?.detail || data.errors?.[0]?.code || `Square request failed with ${response.status}`;
    throw new Error(message);
  }

  return data;
}

// One bounded page of catalog items, so stepped syncs can stay inside
// serverless time limits. Returns the next cursor (or null when done).
export async function listSquareCatalogPage({ cursor = null, limit = 100, ...options } = {}) {
  const params = new URLSearchParams({ types: 'ITEM' });
  params.set('limit', String(Math.max(1, Math.min(1000, Number(limit) || 100))));
  if (cursor) params.set('cursor', cursor);
  const result = await squareRequest(`/v2/catalog/list?${params.toString()}`, options);
  return { objects: result.objects ?? [], cursor: result.cursor ?? null };
}

export async function listSquareCatalogItems({ maxPages = 100, ...options } = {}) {
  const objects = [];
  let cursor;
  let pages = 0;
  do {
    const params = new URLSearchParams({ types: 'ITEM' });
    if (cursor) params.set('cursor', cursor);
    const result = await squareRequest(`/v2/catalog/list?${params.toString()}`, options);
    objects.push(...(result.objects ?? []));
    cursor = result.cursor;
    pages += 1;
  } while (cursor && pages < Math.max(1, maxPages));
  if (cursor) throw new Error('Square catalog exceeded the safe pagination limit.');
  return objects;
}

export async function batchRetrieveSquareInventoryCounts({
  catalogObjectIds = [],
  locationIds = [],
  states = ['IN_STOCK'],
  maxPages = 100,
  ...options
} = {}) {
  const uniqueCatalogIds = [...new Set(catalogObjectIds.filter(Boolean))];
  if (!uniqueCatalogIds.length) return [];
  const counts = [];
  for (const catalogBatch of chunkValues(uniqueCatalogIds, 1000)) {
    let cursor;
    let pages = 0;
    do {
      const result = await squareRequest('/v2/inventory/counts/batch-retrieve', {
        ...options,
        method: 'POST',
        body: {
          catalog_object_ids: catalogBatch,
          location_ids: locationIds.filter(Boolean),
          states,
          limit: 1000,
          ...(cursor ? { cursor } : {}),
        },
      });
      counts.push(...(result.counts ?? []));
      cursor = result.cursor;
      pages += 1;
    } while (cursor && pages < Math.max(1, maxPages));
    if (cursor) throw new Error('Square inventory counts exceeded the safe pagination limit.');
  }
  return counts.map(count => ({
    catalogObjectId: count.catalog_object_id,
    locationId: count.location_id,
    state: count.state,
    quantity: Number(count.quantity ?? 0),
    calculatedAt: count.calculated_at ?? null,
  }));
}

export async function listSquarePayments({
  beginTime,
  endTime,
  locationId,
  limit = 100,
  maxPages = 100,
  ...options
} = {}) {
  const payments = [];
  let cursor;
  let pages = 0;
  do {
    const params = new URLSearchParams();
    if (beginTime) params.set('begin_time', beginTime);
    if (endTime) params.set('end_time', endTime);
    if (locationId) params.set('location_id', locationId);
    if (cursor) params.set('cursor', cursor);
    params.set('sort_order', 'DESC');
    params.set('limit', String(Math.max(1, Math.min(100, Number(limit) || 100))));
    const result = await squareRequest(`/v2/payments?${params.toString()}`, options);
    payments.push(...(result.payments ?? []));
    cursor = result.cursor;
    pages += 1;
  } while (cursor && pages < Math.max(1, maxPages));
  if (cursor) throw new Error('Square payments exceeded the safe pagination limit. Narrow the reporting period and try again.');
  return payments.map(payment => ({
    id: payment.id,
    orderId: payment.order_id ?? null,
    status: payment.status,
    amountCents: Number(payment.amount_money?.amount ?? 0),
    refundedCents: Number(payment.refunded_money?.amount ?? 0),
    netAmountCents: Number(payment.amount_money?.amount ?? 0) - Number(payment.refunded_money?.amount ?? 0),
    currency: payment.amount_money?.currency ?? 'USD',
    sourceType: payment.source_type ?? null,
    createdAt: payment.created_at ?? null,
    updatedAt: payment.updated_at ?? null,
    receiptUrl: payment.receipt_url ?? null,
  }));
}

function chunkValues(values, size) {
  const chunks = [];
  for (let index = 0; index < values.length; index += size) chunks.push(values.slice(index, index + size));
  return chunks;
}

export async function searchSquareOrders({
  locationIds = [],
  startAt,
  endAt,
  states = ['COMPLETED'],
  limit = 1000,
  maxPages = 100,
  ...options
} = {}) {
  const locations = [...new Set(locationIds.filter(Boolean))];
  if (!locations.length) throw new Error('Square order history requires a location ID.');
  const query = {
    filter: {
      ...(startAt || endAt ? { date_time_filter: { closed_at: definedOnly({ start_at: startAt, end_at: endAt }) } } : {}),
      ...(states?.length ? { state_filter: { states } } : {}),
    },
    sort: { sort_field: 'CLOSED_AT', sort_order: 'ASC' },
  };
  const orders = [];
  let cursor;
  let pages = 0;
  do {
    const result = await squareRequest('/v2/orders/search', {
      ...options,
      method: 'POST',
      body: {
        location_ids: locations,
        query,
        limit: Math.max(1, Math.min(1000, Number(limit) || 1000)),
        ...(cursor ? { cursor } : {}),
        return_entries: false,
      },
    });
    orders.push(...(result.orders ?? []));
    cursor = result.cursor;
    pages += 1;
  } while (cursor && pages < Math.max(1, maxPages));
  if (cursor) throw new Error('Square order history exceeded the safe pagination limit. Narrow the sync range and try again.');
  return orders;
}

export async function batchCreateSquarePhysicalCounts({
  counts = [],
  locationId,
  occurredAt = new Date().toISOString(),
  idempotencyKey = crypto.randomUUID(),
  ...options
} = {}) {
  const changes = counts
    .filter(count => count?.catalogObjectId && Number.isFinite(Number(count.quantity)))
    .map(count => ({
      type: 'PHYSICAL_COUNT',
      physical_count: {
        catalog_object_id: count.catalogObjectId,
        location_id: count.locationId || locationId,
        state: 'IN_STOCK',
        quantity: String(Math.max(0, Number(count.quantity))),
        occurred_at: count.occurredAt || occurredAt,
      },
    }))
    .filter(change => change.physical_count.location_id);
  if (!changes.length) return { counts: [], changes: [] };
  const result = await squareRequest('/v2/inventory/changes/batch-create', {
    ...options,
    method: 'POST',
    body: {
      idempotency_key: String(idempotencyKey).slice(0, 45),
      changes,
      ignore_unchanged_counts: true,
    },
  });
  return { counts: result.counts ?? [], changes: result.changes ?? [] };
}

export async function searchSquareCatalogObjects({
  objectTypes = ['ITEM'],
  exactAttribute = null,
  prefixAttribute = null,
  limit = 100,
  ...options
} = {}) {
  const body = {
    object_types: objectTypes,
    limit: Math.max(1, Math.min(1000, Number(limit) || 100)),
    include_deleted_objects: false,
  };
  if (exactAttribute) {
    body.query = { exact_query: { attribute_name: exactAttribute.name, attribute_value: exactAttribute.value } };
  } else if (prefixAttribute) {
    body.query = { prefix_query: { attribute_name: prefixAttribute.name, attribute_prefix: prefixAttribute.value } };
  }
  const result = await squareRequest('/v2/catalog/search', { ...options, method: 'POST', body });
  return result.objects ?? [];
}

export async function retrieveSquareCatalogObject({ objectId, includeRelated = true, ...options } = {}) {
  const params = includeRelated ? '?include_related_objects=true' : '';
  const result = await squareRequest(`/v2/catalog/object/${encodeURIComponent(objectId)}${params}`, options);
  return { object: result.object ?? null, relatedObjects: result.related_objects ?? [] };
}

export async function upsertSquareCatalogObject({ object, idempotencyKey = crypto.randomUUID(), ...options } = {}) {
  const result = await squareRequest('/v2/catalog/object', {
    ...options,
    method: 'POST',
    body: { idempotency_key: String(idempotencyKey).slice(0, 45), object },
  });
  return { object: result.catalog_object ?? null, idMappings: result.id_mappings ?? [] };
}

export async function deleteSquareCatalogObject({ objectId, ...options } = {}) {
  const result = await squareRequest(`/v2/catalog/object/${encodeURIComponent(objectId)}`, { ...options, method: 'DELETE' });
  return { deletedObjectIds: result.deleted_object_ids ?? [] };
}

// Pure builder for a brand-new Square ITEM object with one sellable variation,
// so the payload shape stays testable without network calls.
export function buildSquareItemObject({
  name,
  description = '',
  sku = '',
  upc = '',
  priceCents = null,
  currency = 'USD',
  categoryId = null,
  variationName = 'Regular',
} = {}) {
  const itemName = String(name || '').trim();
  if (!itemName) throw new Error('An item name is required to create a Square item.');
  const variationData = {
    name: String(variationName || 'Regular').trim() || 'Regular',
    track_inventory: true,
    ...(Number.isFinite(Number(priceCents)) && priceCents !== null
      ? { pricing_type: 'FIXED_PRICING', price_money: { amount: Math.max(0, Math.round(Number(priceCents))), currency } }
      : { pricing_type: 'VARIABLE_PRICING' }),
  };
  if (String(sku || '').trim()) variationData.sku = String(sku).trim();
  if (String(upc || '').trim()) variationData.upc = String(upc).trim();
  return {
    type: 'ITEM',
    id: '#new-item',
    item_data: {
      name: itemName,
      ...(String(description || '').trim() ? { description: String(description).trim() } : {}),
      ...(categoryId ? { categories: [{ id: categoryId }] } : {}),
      variations: [{
        type: 'ITEM_VARIATION',
        id: '#new-variation',
        item_variation_data: variationData,
      }],
    },
  };
}

export function normalizeSquareCatalogItemsForInventory(objects = []) {
  const rows = [];
  for (const object of objects ?? []) {
    const itemData = object.itemData ?? object.item_data ?? {};
    const variations = itemData.variations ?? [];
    const category = itemData.categories?.[0]?.name
      ?? itemData.category_id
      ?? object.category
      ?? 'Store';
    const hidden = isSquareItemHidden(object, itemData);

    for (const variation of variations) {
      const variationData = variation.itemVariationData ?? variation.item_variation_data ?? {};
      const priceMoney = variationData.priceMoney ?? variationData.price_money ?? {};
      const amount = typeof priceMoney.amount === 'bigint'
        ? Number(priceMoney.amount)
        : Number(priceMoney.amount ?? 0);
      rows.push({
        squareId: variation.id,
        squareItemId: object.id,
        squareVariationId: variation.id,
        sku: variationData.sku ?? '',
        name: [itemData.name, variationData.name].filter(Boolean).join(' - ') || itemData.name || variationData.name || '',
        description: itemData.description ?? '',
        priceCents: Number.isFinite(amount) ? amount : 0,
        currency: priceMoney.currency ?? 'USD',
        category,
        active: object.is_deleted !== true && variation.is_deleted !== true && itemData.is_archived !== true,
        hidden,
        source: 'square',
        updatedAt: variation.updated_at ?? object.updated_at ?? null,
      });
    }
  }
  return rows.filter(row => row.squareItemId && row.squareVariationId && row.name);
}

// ─── RV pricing: Square is the source of truth ─────────────────────────────
// Midway never computes tax itself. Every RV quote that can turn into a charge
// is sent to Square's order calculator with the location's Square-configured
// taxes, and the booking stores exactly what Square returns. If Square has no
// tax for the location we refuse to price the stay rather than silently
// charging $0 tax (the bug this replaced: tax was hard-coded to 0).

const RV_TAX_CACHE_TTL_MS = 5 * 60 * 1000;
const rvTaxCache = new Map();

export class RvTaxNotConfiguredError extends Error {
  constructor(message = 'Sales tax is not set up in Square for this location, so RV checkout is paused. Add the tax in Square (Items → Taxes), then try again.') {
    super(message);
    this.name = 'RvTaxNotConfiguredError';
    this.code = 'RV_TAX_NOT_CONFIGURED';
    this.status = 409;
  }
}

export function clearRvTaxCache() {
  rvTaxCache.clear();
}

// Which Square taxes apply to RV stays. Explicit ids (SQUARE_RV_TAX_IDS) win;
// otherwise every enabled Square tax at this location applies — the same set
// the register charges.
export async function resolveRvSquareTaxes({ env = {}, fetchImpl = globalThis.fetch } = {}) {
  const locationId = readSquareValue(env, 'locationId');
  const explicitIds = parseIdList(readSquareValue(env, 'rvTaxIds'));
  const cacheKey = `${readSquareValue(env, 'environment') || 'sandbox'}:${locationId}:${explicitIds.join(',')}`;
  const cached = rvTaxCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.taxes;

  const objects = explicitIds.length
    ? (await squareRequest('/v2/catalog/batch-retrieve', {
      method: 'POST',
      body: { object_ids: explicitIds, include_related_objects: false },
      env,
      fetchImpl,
    })).objects ?? []
    : await searchSquareCatalogObjects({ objectTypes: ['TAX'], limit: 1000, env, fetchImpl });

  const taxes = objects
    .filter(object => object?.type === 'TAX' && !object.is_deleted)
    .filter(object => object.tax_data?.enabled !== false)
    .filter(object => isPresentAtLocation(object, locationId))
    .map(object => ({
      id: object.id,
      name: object.tax_data?.name || 'Tax',
      percentage: object.tax_data?.percentage ?? null,
      inclusionType: object.tax_data?.inclusion_type || 'ADDITIVE',
    }));

  rvTaxCache.set(cacheKey, { taxes, expiresAt: Date.now() + RV_TAX_CACHE_TTL_MS });
  return taxes;
}

async function rvOrderTaxes({ quote, env, fetchImpl }) {
  const ids = Array.isArray(quote?.squareTaxIds) && quote.squareTaxIds.length
    ? quote.squareTaxIds
    : (await resolveRvSquareTaxes({ env, fetchImpl })).map(tax => tax.id);
  if (!ids.length && !isTruthy(readSquareValue(env, 'rvTaxExempt'))) {
    throw new RvTaxNotConfiguredError();
  }
  return ids.map(id => ({ uid: `tax-${id}`.slice(0, 60), catalog_object_id: id, scope: 'ORDER' }));
}

async function buildRvSquareOrder({ hold, bookingCode = null, env, fetchImpl }) {
  const squareConfig = validateSquareCheckoutConfig({ ...env, checkoutSurface: 'payment-link' });
  const lineItems = createRvLineItems(hold, {
    extraVehicleCatalogObjectId: extraVehicleCatalogObjectId(env),
  });
  const order = {
    location_id: squareConfig.locationId,
    line_items: lineItems,
  };
  const explicitTaxIds = parseIdList(readSquareValue(env, 'rvTaxIds'));
  if (!explicitTaxIds.length && lineItems.every(line => line.catalog_object_id)) {
    // Every line is a Square catalog item: let Square apply each item's own
    // taxes, the same way the register does in person.
    order.pricing_options = { auto_apply_taxes: true };
  } else {
    // Custom-amount lines (no catalog item) or pinned tax ids: apply the
    // location's Square taxes to the whole order.
    const taxes = await rvOrderTaxes({ quote: hold.quote, env, fetchImpl });
    if (taxes.length) order.taxes = taxes;
  }
  if (bookingCode) {
    order.reference_id = bookingCode;
    order.metadata = {
      booking_code: bookingCode,
      hold_id: hold.id || '',
      rv_site_id: hold.rvSiteId || '',
      rv_site_ids: (hold.rvSiteIds ?? hold.siteIds ?? hold.quote?.siteIds ?? [hold.rvSiteId]).filter(Boolean).join(','),
    };
  }
  return order;
}

// Overlay Square's numbers on a local quote. Only Square's totals are kept.
export function applySquareOrderPricing(quote, order = {}) {
  const lines = Array.isArray(order.line_items) ? order.line_items : [];
  const feeCents = lines
    .filter(line => line.metadata?.fee_type === 'extra_vehicle')
    .reduce((sum, line) => sum + Number(line.gross_sales_money?.amount ?? 0), 0);
  const grossCents = lines.reduce((sum, line) => sum + Number(line.gross_sales_money?.amount ?? 0), 0);
  const taxCents = Number(order.total_tax_money?.amount ?? 0);
  const totalCents = Number(order.total_money?.amount ?? 0);
  const siteLineGross = new Map(lines
    .filter(line => !line.metadata?.fee_type && line.metadata?.rv_site_id)
    .map(line => [line.metadata.rv_site_id, Number(line.gross_sales_money?.amount ?? 0)]));

  return {
    ...quote,
    sites: Array.isArray(quote.sites)
      ? quote.sites.map(site => (siteLineGross.has(site.siteId) ? { ...site, subtotalCents: siteLineGross.get(site.siteId) } : site))
      : quote.sites,
    subtotalCents: grossCents - feeCents,
    feeCents,
    extraVehicleFeeCents: feeCents,
    taxCents,
    totalCents,
    currency: order.total_money?.currency ?? quote.currency ?? 'USD',
    taxes: (order.taxes ?? []).map(tax => ({
      squareTaxId: tax.catalog_object_id ?? null,
      name: tax.name ?? 'Tax',
      percentage: tax.percentage ?? null,
      amountCents: Number(tax.applied_money?.amount ?? 0),
    })),
    squareTaxIds: (order.taxes ?? []).map(tax => tax.catalog_object_id).filter(Boolean),
    pricedBy: 'square',
  };
}

// Price an RV quote with Square's order calculator. Nothing is created in
// Square; this only asks Square what it will charge.
export async function priceRvQuoteWithSquare({ quote, env = {}, fetchImpl = globalThis.fetch } = {}) {
  if (!quote) throw new Error('Quote is required.');
  const hold = {
    id: 'quote',
    rvSiteId: quote.siteId,
    rvSiteIds: quote.siteIds ?? [quote.siteId],
    startDate: quote.startDate,
    endDate: quote.endDate,
    quote: { ...quote, squareTaxIds: null },
  };
  const order = await buildRvSquareOrder({ hold, env, fetchImpl });
  const result = await squareRequest('/v2/orders/calculate', {
    method: 'POST',
    body: { order },
    env,
    fetchImpl,
  });
  if (!result.order?.total_money) throw new Error('Square did not return a price for this stay.');
  const priced = applySquareOrderPricing(quote, result.order);
  if (priced.taxCents <= 0 && priced.subtotalCents + priced.feeCents > 0 && !isTruthy(readSquareValue(env, 'rvTaxExempt'))) {
    throw new RvTaxNotConfiguredError('Square charged no tax on this RV stay, so checkout is paused. In Square, turn on tax for the RV site items (Items → the RV item → Taxes), then try again.');
  }
  return priced;
}

function parseIdList(value) {
  if (!value) return [];
  const list = Array.isArray(value) ? value : String(value).split(',');
  return list.map(item => String(item).trim()).filter(Boolean);
}

function isTruthy(value) {
  return value === true || /^(1|true|yes)$/i.test(String(value ?? '').trim());
}

function isPresentAtLocation(object, locationId) {
  if (!locationId) return true;
  if (Array.isArray(object.absent_at_location_ids) && object.absent_at_location_ids.includes(locationId)) return false;
  if (object.present_at_all_locations === false) {
    return Array.isArray(object.present_at_location_ids) && object.present_at_location_ids.includes(locationId);
  }
  return true;
}

export async function createRvCheckoutPaymentLink({
  hold,
  bookingCode,
  customer,
  redirectUrl,
  env = {},
  fetchImpl = globalThis.fetch,
}) {
  let squareConfig;
  try {
    squareConfig = validateSquareCheckoutConfig({
      ...env,
      checkoutSurface: 'payment-link',
    });
  } catch (error) {
    throw error;
  }
  if (readSquareValue(env, 'nodeEnv') === 'production' && !readSquareValue(env, 'webhookSignatureKey')) {
    throw new Error('Square webhook signature key is required before sending hosted payment links in production.');
  }

  const siteNumbers = hold.quote.siteNumbers?.length ? hold.quote.siteNumbers : [hold.quote.siteNumber];
  const description = `RV Site${siteNumbers.length === 1 ? '' : 's'} ${siteNumbers.join(', ')}, ${hold.startDate} to ${hold.endDate}`;
  const payload = {
    idempotency_key: `rv-${hold.id}`,
    description,
    payment_note: bookingCode,
    order: await buildRvSquareOrder({ hold, bookingCode, env, fetchImpl }),
    checkout_options: {
      ask_for_shipping_address: false,
      redirect_url: redirectUrl,
    },
  };

  let result;
  try {
    result = await squareRequest('/v2/online-checkout/payment-links', {
      method: 'POST',
      body: payload,
      env,
      fetchImpl,
    });
  } catch (error) {
    throw error;
  }

  if (!result.payment_link?.url) {
    throw new Error('Square did not return a payment link URL.');
  }

  const squareOrder = result.related_resources?.orders?.[0] ?? null;
  return {
    mode: 'square',
    paymentLinkId: result.payment_link?.id,
    orderId: squareOrder?.id ?? result.payment_link?.order_id,
    checkoutUrl: result.payment_link?.url,
    // What Square will actually charge — callers store this, not a local guess.
    quote: squareOrder?.total_money ? applySquareOrderPricing(hold.quote, squareOrder) : null,
  };
}

export function createRvWebPaymentSession({
  hold,
  bookingCode,
  env = {},
}) {
  const applicationId = readSquareValue(env, 'applicationId');
  const locationId = readSquareValue(env, 'locationId');
  const squareEnvironment = readSquareValue(env, 'environment') || 'sandbox';
  const nodeEnv = readSquareValue(env, 'nodeEnv');

  if (!applicationId || !locationId || !SQUARE_ENVIRONMENTS.has(squareEnvironment)) {
    const errors = [];
    if (!applicationId) errors.push('Square application ID is required');
    if (!locationId) errors.push('Square location ID is required');
    if (!SQUARE_ENVIRONMENTS.has(squareEnvironment)) errors.push('Square environment must be "sandbox" or "production"');
    throw new Error(`Square checkout is not configured: ${errors.join('; ')}.`);
  }
  if (nodeEnv === 'production' && squareEnvironment !== 'production') {
    throw new Error('Square checkout is not configured: Square environment must be production when the platform is running in production.');
  }

  if (hold.quote?.pricedBy !== 'square') {
    throw new Error('This stay has not been priced by Square yet, so it cannot be charged. Please try again.');
  }

  return {
    mode: 'web-payments',
    applicationId,
    locationId,
    environment: squareEnvironment,
    bookingCode,
    amountCents: hold.quote.totalCents,
    currency: hold.quote.currency,
  };
}

export async function createSquareWebPayment({
  booking,
  sourceId,
  verificationToken,
  idempotencyKey,
  env = {},
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!booking) throw new Error('Booking is required.');
  if (!sourceId) throw new Error('Square payment source token is required.');

  const amountCents = Number(booking.totalCents);
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new Error('Booking payment amount is invalid.');
  }

  const squareConfig = validateSquareCheckoutConfig(env);
  const paymentIdempotencyKey = squareIdempotencyKey(idempotencyKey || `payment-${booking.bookingCode}`, 'payment');
  const squareOrder = booking.squareOrderId
    ? (await squareRequest(`/v2/orders/${encodeURIComponent(booking.squareOrderId)}`, { env, fetchImpl })).order
    : await createRvOrderForBooking({
      booking,
      env,
      fetchImpl,
      idempotencyKey: paymentIdempotencyKey,
      returnOrder: true,
    });
  const orderId = squareOrder?.id ?? null;
  // Square's order total (price + Square-calculated tax) is the amount charged.
  const squareTotalCents = Number(squareOrder?.total_money?.amount ?? NaN);
  if (!Number.isInteger(squareTotalCents) || squareTotalCents <= 0) {
    throw new Error('Square did not return a total for this booking.');
  }
  if (squareTotalCents !== amountCents) {
    throw new Error(`The price changed in Square (now ${formatCents(squareTotalCents)}, quoted ${formatCents(amountCents)}). Please start the booking again to see the current total.`);
  }
  const payload = {
    idempotency_key: paymentIdempotencyKey,
    source_id: sourceId,
    amount_money: {
      amount: squareTotalCents,
      currency: squareOrder.total_money.currency || booking.currency || 'USD',
    },
    location_id: squareConfig.locationId,
    order_id: orderId || undefined,
    reference_id: booking.bookingCode,
    note: `RV booking ${booking.bookingCode}`,
    autocomplete: true,
  };

  if (booking.customerEmail) payload.buyer_email_address = booking.customerEmail;
  if (verificationToken) payload.verification_token = verificationToken;

  const result = await squareRequest('/v2/payments', {
    method: 'POST',
    body: payload,
    env,
    fetchImpl,
  });
  const payment = result.payment ?? {};

  return {
    mode: 'square',
    paymentId: payment.id,
    status: payment.status,
    amountCents: Number(payment.amount_money?.amount ?? amountCents),
    currency: payment.amount_money?.currency ?? booking.currency ?? 'USD',
    receiptUrl: payment.receipt_url ?? null,
    orderId: payment.order_id ?? orderId ?? null,
  };
}

export async function createRvOrderForBooking({
  booking,
  env = {},
  fetchImpl = globalThis.fetch,
  idempotencyKey,
  returnOrder = false,
} = {}) {
  if (!booking) throw new Error('Booking is required.');

  const hold = holdFromBooking(booking);
  const order = await buildRvSquareOrder({ hold, bookingCode: booking.bookingCode, env, fetchImpl });
  order.metadata.hold_id = booking.holdId || '';
  const result = await squareRequest('/v2/orders', {
    method: 'POST',
    env,
    fetchImpl,
    body: {
      idempotency_key: squareIdempotencyKey(`${idempotencyKey || `payment-${booking.bookingCode}`}-order`, 'order'),
      order,
    },
  });

  if (returnOrder) return result.order ?? null;
  return result.order?.id ?? null;
}

function formatCents(cents) {
  return `$${(Number(cents || 0) / 100).toFixed(2)}`;
}

export async function createSquareRefund({
  booking,
  amountCents,
  reason,
  idempotencyKey,
  env = {},
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!booking) throw new Error('Booking is required.');
  const refundAmountCents = Number(amountCents ?? booking.totalCents);
  if (!Number.isInteger(refundAmountCents) || refundAmountCents <= 0) {
    throw new Error('Refund amount must be a positive whole-cent amount.');
  }
  if (refundAmountCents > Number(booking.totalCents ?? 0)) {
    throw new Error('Refund amount cannot exceed the booking total.');
  }

  const paymentId = booking.squarePaymentId;
  if (!paymentId) {
    throw new Error('Booking does not have a Square payment id to refund.');
  }

  validateSquareCheckoutConfig({
    ...env,
    checkoutSurface: 'payment-link',
  });
  const payload = {
    idempotency_key: idempotencyKey || `refund-${booking.bookingCode}-${refundAmountCents}`,
    payment_id: paymentId,
    amount_money: {
      amount: refundAmountCents,
      currency: booking.currency || 'USD',
    },
    reason: reason || `Refund for booking ${booking.bookingCode}`,
  };

  const result = await squareRequest('/v2/refunds', {
    method: 'POST',
    body: payload,
    env,
    fetchImpl,
  });
  const refund = result.refund ?? {};

  return {
    mode: 'square',
    refundId: refund.id,
    status: refund.status,
    amountCents: Number(refund.amount_money?.amount ?? refundAmountCents),
    currency: refund.amount_money?.currency ?? booking.currency ?? 'USD',
    paymentId: refund.payment_id ?? paymentId,
    reason: reason || null,
  };
}

function readSquareValue(config, key) {
  const value = config?.[key];
  if (value === undefined || value === null || value === '') return undefined;
  return typeof value === 'string' ? value.trim() : value;
}

function definedOnly(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== null && item !== ''));
}

export function squareIdempotencyKey(value, prefix = 'square') {
  const raw = String(value || '').trim();
  const sanitizedPrefix = String(prefix || 'square')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 12) || 'square';
  if (raw && raw.length <= SQUARE_IDEMPOTENCY_KEY_MAX_LENGTH) return raw;

  const source = raw || `${sanitizedPrefix}-${crypto.randomUUID()}`;
  const digest = crypto.createHash('sha256').update(source).digest('hex').slice(0, 24);
  return `${sanitizedPrefix}-${digest}`.slice(0, SQUARE_IDEMPOTENCY_KEY_MAX_LENGTH);
}

function createRvLineItem(hold) {
  const lineItem = {
    name: `RV Site ${hold.quote.siteNumber}`,
    note: `${hold.startDate} to ${hold.endDate} · ${hold.quote.sku || 'RV nightly stay'}`,
    quantity: String(hold.quote.nights),
    base_price_money: {
      amount: hold.quote.nightlyPriceCents,
      currency: hold.quote.currency,
    },
    metadata: {
      rv_site_id: hold.rvSiteId,
      start_date: hold.startDate,
      end_date: hold.endDate,
      sku: hold.quote.sku || '',
    },
  };

  if (hold.quote.squareCatalogObjectId) {
    lineItem.catalog_object_id = hold.quote.squareCatalogObjectId;
  }

  return lineItem;
}

function createRvLineItems(hold, { extraVehicleCatalogObjectId = null } = {}) {
  const siteLines = Array.isArray(hold.quote?.sites) && hold.quote.sites.length
    ? hold.quote.sites
    : null;
  const lineItems = siteLines
    ? siteLines.map(line => {
      const lineItem = {
        name: `RV Site ${line.siteNumber}`,
        note: `${hold.startDate} to ${hold.endDate} · ${line.sku || 'RV nightly stay'}`,
        quantity: String(line.nights || hold.quote.nights),
        base_price_money: {
          amount: line.nightlyPriceCents,
          currency: hold.quote.currency,
        },
        metadata: {
          rv_site_id: line.siteId,
          start_date: hold.startDate,
          end_date: hold.endDate,
          sku: line.sku || '',
        },
      };
      if (line.squareCatalogObjectId) lineItem.catalog_object_id = line.squareCatalogObjectId;
      return lineItem;
    })
    : [createRvLineItem(hold)];
  const extraVehicles = Math.max(0, Number(hold.quote?.vehicles || 1) - 1);
  const extraVehicleFeeCents = Number(hold.quote?.extraVehicleFeeCents || 0);

  if (extraVehicles > 0 && extraVehicleFeeCents > 0) {
    const lineItem = {
      name: 'Extra vehicle',
      note: `${extraVehicles} extra vehicle${extraVehicles === 1 ? '' : 's'} · ${hold.startDate} to ${hold.endDate}`,
      quantity: String(extraVehicles),
      base_price_money: {
        amount: Math.round(extraVehicleFeeCents / extraVehicles),
        currency: hold.quote.currency,
      },
      metadata: {
        rv_site_id: hold.rvSiteId,
        start_date: hold.startDate,
        end_date: hold.endDate,
        fee_type: 'extra_vehicle',
      },
    };
    if (extraVehicleCatalogObjectId) lineItem.catalog_object_id = extraVehicleCatalogObjectId;
    lineItems.push(lineItem);
  }

  return lineItems;
}

function holdFromBooking(booking) {
  const siteLines = Array.isArray(booking.siteLines) && booking.siteLines.length
    ? booking.siteLines
    : null;
  const nights = Number(booking.nights || 1);
  const currency = booking.currency || 'USD';
  const siteIds = booking.rvSiteIds ?? booking.siteIds ?? [booking.rvSiteId].filter(Boolean);

  return {
    id: booking.holdId || booking.id || booking.bookingCode,
    rvSiteId: booking.rvSiteId,
    rvSiteIds: siteIds,
    siteIds,
    startDate: booking.startDate,
    endDate: booking.endDate,
    quote: {
      siteNumber: siteNumberFromBooking(booking),
      siteNumbers: siteLines?.map(line => line.siteNumber).filter(Boolean) ?? [siteNumberFromBooking(booking)].filter(Boolean),
      siteIds,
      sites: siteLines,
      nights,
      vehicles: Number(booking.vehicles || 1),
      extraVehicleFeeCents: Number(booking.feeCents || 0),
      nightlyPriceCents: nights > 0 ? Math.round(Number(booking.subtotalCents || 0) / nights) : Number(booking.subtotalCents || 0),
      squareCatalogObjectId: booking.squareCatalogObjectId ?? null,
      sku: booking.sku || '',
      taxCents: Number(booking.taxCents || 0),
      totalCents: Number(booking.totalCents || 0),
      currency,
    },
  };
}

function siteNumberFromBooking(booking = {}) {
  const raw = String(booking.siteNumber || booking.rvSiteId || booking.siteId || '').trim();
  return raw.replace(/^rv-/, '').replace(/^tent-/, 'T') || raw;
}

function extraVehicleCatalogObjectId(config = {}) {
  const ids = readSquareValue(config, 'rvVariationIds') || {};
  return ids.extraVehicle || ids.extra_vehicle || ids.extraVehicleFee || null;
}

function isSquareItemHidden(object = {}, itemData = {}) {
  const visibility = String(
    itemData.ecom_visibility
    ?? itemData.visibility
    ?? object.ecom_visibility
    ?? '',
  ).toUpperCase();
  return visibility === 'HIDDEN' || visibility === 'UNAVAILABLE';
}

export function verifySquareWebhookSignature({ rawBody, signature, notificationUrl, signatureKey }) {
  if (!rawBody || !signature || !notificationUrl || !signatureKey) return false;
  const hmac = crypto.createHmac('sha256', signatureKey);
  hmac.update(notificationUrl + rawBody);
  const expected = hmac.digest('base64');

  const expectedBuffer = Buffer.from(expected);
  const actualBuffer = Buffer.from(signature);
  return expectedBuffer.length === actualBuffer.length && crypto.timingSafeEqual(expectedBuffer, actualBuffer);
}

export function createEditPaymentSession({ bookingCode, diffCents, env = {} }) {
  const applicationId = readSquareValue(env, 'applicationId');
  const locationId = readSquareValue(env, 'locationId');
  const squareEnvironment = readSquareValue(env, 'environment') || 'sandbox';
  if (!applicationId || !locationId) {
    throw new Error('Square checkout is not configured for supplemental payments.');
  }
  return {
    mode: 'web-payments',
    applicationId,
    locationId,
    environment: squareEnvironment,
    bookingCode,
    amountCents: diffCents,
    currency: 'USD',
  };
}

export async function createSquareSupplementPayment({
  booking,
  diffCents,
  sourceId,
  verificationToken,
  idempotencyKey,
  env = {},
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!booking) throw new Error('Booking is required.');
  if (!sourceId) throw new Error('Square payment source token is required.');

  const amount = Number(diffCents);
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new Error('Supplemental payment amount must be a positive integer in cents.');
  }

  const squareConfig = validateSquareCheckoutConfig(env);
  const key = squareIdempotencyKey(idempotencyKey || `supplement-${booking.bookingCode}`, 'supplement');

  const payload = {
    idempotency_key: key,
    source_id: sourceId,
    amount_money: { amount, currency: booking.currency || 'USD' },
    location_id: squareConfig.locationId,
    reference_id: booking.bookingCode,
    note: `Edit supplement for ${booking.bookingCode}`,
    autocomplete: true,
  };
  if (booking.customerEmail) payload.buyer_email_address = booking.customerEmail;
  if (verificationToken) payload.verification_token = verificationToken;

  const result = await squareRequest('/v2/payments', { method: 'POST', body: payload, env, fetchImpl });
  const payment = result.payment ?? {};
  return {
    mode: 'square',
    paymentId: payment.id,
    status: payment.status,
    amountCents: Number(payment.amount_money?.amount ?? amount),
    currency: payment.amount_money?.currency ?? 'USD',
  };
}
