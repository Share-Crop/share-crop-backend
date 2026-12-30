const express = require('express');
const router = express.Router();
const pool = require('../db');
const { replaceFieldGalleryImages, attachGalleryToFieldRows } = require('./fieldHelpers');
const {
  completeFieldHarvest,
  markFieldShipped,
  listHarvestEventsForField,
  listAgainField,
} = require('../src/modules/fields/fieldHarvestService');

async function attachLastSeasonYield(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  const ids = rows.map((r) => r.id).filter(Boolean);
  if (!ids.length) return;
  try {
    const { rows: events } = await pool.query(
      `SELECT DISTINCT ON (field_id)
          field_id, total_quantity, unit, created_at
       FROM field_harvest_events
       WHERE field_id = ANY($1::uuid[])
       ORDER BY field_id, created_at DESC`,
      [ids]
    );
    const byId = new Map(events.map((e) => [String(e.field_id), e]));
    for (const row of rows) {
      const e = byId.get(String(row.id));
      if (!e) {
        row.last_season_yield = null;
        row.last_season_yield_unit = null;
        row.last_season_harvested_at = null;
        continue;
      }
      const qty = parseFloat(e.total_quantity);
      row.last_season_yield = Number.isFinite(qty) ? qty : null;
      row.last_season_yield_unit = e.unit || null;
      row.last_season_harvested_at = e.created_at || null;
    }
  } catch (err) {
    // Table may be missing on older DBs — leave fields without last-season data.
    if (err.code !== '42P01') console.warn('attachLastSeasonYield:', err.message);
  }
}

/** Canonical harvest yield unit (migration 042: total_production_unit). */
function normalizeTotalProductionUnit(raw) {
  if (raw == null || raw === '') return 'kg';
  const s = String(raw).trim().toLowerCase();
  if (['kg', 'kilogram', 'kilograms'].includes(s)) return 'kg';
  if (['l', 'lt', 'liter', 'liters', 'litre', 'litres'].includes(s)) return 'L';
  if (['lbs', 'lb', 'pound', 'pounds'].includes(s)) return 'lbs';
  if (['units', 'unit', 'pcs', 'pieces'].includes(s)) return 'units';
  return 'kg';
}

function productionRateUnitFromTotalUnit(totalUnit) {
  return `${normalizeTotalProductionUnit(totalUnit)}/m²`;
}

/** Normalize estimated delivery from API / form (ISO date string or datetime). */
function parseEstimatedDeliveryDate(body) {
  if (!body || typeof body !== 'object') return null;
  const raw = body.estimated_delivery_date ?? body.estimatedDeliveryDate ?? body.delivery_time ?? body.deliveryTime;
  if (raw == null || raw === '') return null;
  const s = String(raw).trim();
  if (!s) return null;
  const ymd = s.slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return ymd;
  try {
    const dt = new Date(s);
    if (!isNaN(dt.getTime())) return dt.toISOString().slice(0, 10);
  } catch {
    /* ignore */
  }
  return null;
}

const MAX_SHIPPING_DESTINATIONS = 100;

function normalizeIso2(code) {
  if (code == null || code === '') return '';
  const s = String(code).trim().toUpperCase();
  return /^[A-Z]{2}$/.test(s) ? s : '';
}

/**
 * Normalize shipping_destinations from API body to a JSON-serializable array.
 * Items: { type: 'country'|'city'|'region', countryCode: 'DE', city?: 'Berlin', region?: 'Florida', ... }
 */
function parseShippingDestinationsBody(body) {
  if (!body || typeof body !== 'object') return [];
  const raw = body.shipping_destinations ?? body.shippingDestinations;
  if (raw == null || raw === '') return [];
  let arr = raw;
  if (typeof raw === 'string') {
    try {
      arr = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const type = String(item.type || '').toLowerCase();
    const countryCode = normalizeIso2(item.countryCode ?? item.country_code);
    const city = item.city != null ? String(item.city).trim().slice(0, 120) : '';
    const label = item.label != null ? String(item.label).trim().slice(0, 200) : '';
    const region = item.region != null ? String(item.region).trim().slice(0, 120) : '';
    const regionCode = item.regionCode != null ? String(item.regionCode).trim().slice(0, 20) : '';
    if (type === 'country' && countryCode) {
      const key = `c:${countryCode}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ type: 'country', countryCode, ...(label ? { label } : {}) });
    } else if (type === 'city' && countryCode && city) {
      const mapboxId = (item.mapboxId ?? item.mapbox_id) != null
        ? String(item.mapboxId ?? item.mapbox_id).trim().slice(0, 120)
        : '';
      const key = mapboxId
        ? `id:${mapboxId}`
        : `t:${countryCode}:${city.toLowerCase()}:${region.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = { type: 'city', countryCode, city, ...(label ? { label } : {}) };
      if (region) entry.region = region;
      if (regionCode) entry.regionCode = regionCode;
      if (mapboxId) entry.mapboxId = mapboxId;
      if (Array.isArray(item.center) && item.center.length >= 2) {
        entry.center = [Number(item.center[0]), Number(item.center[1])];
      }
      out.push(entry);
    } else if (type === 'region' && countryCode && (region || regionCode)) {
      const key = `r:${countryCode}:${(regionCode || region).toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = { type: 'region', countryCode };
      if (region) entry.region = region;
      if (regionCode) entry.regionCode = regionCode;
      if (label) entry.label = label;
      out.push(entry);
    }
    if (out.length >= MAX_SHIPPING_DESTINATIONS) break;
  }
  return out;
}

/** Keep DB CHECK on shipping_scope satisfied; coarse summary for legacy filters. */
function deriveShippingScopeFromDestinations(destinations, clientScope) {
  const d = Array.isArray(destinations) ? destinations : [];
  if (d.length === 0) {
    const s = String(clientScope || 'Global').trim();
    return ['City', 'Country', 'Global'].includes(s) ? s : 'Global';
  }
  const countryOnly = d.every((x) => x.type === 'country');
  const placeOnly = d.every((x) => x.type === 'city' || x.type === 'region');
  if (countryOnly && d.length === 1) return 'Country';
  if (placeOnly && d.length === 1) return 'City';
  return 'Global';
}

/** Serialize API JSON/JSONB payloads for PostgreSQL (avoids "invalid input syntax for type json"). */
function serializeJsonbParam(raw) {
  if (raw == null || raw === '') return null;
  let value = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      value = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  return JSON.stringify(value);
}

/** Delivery tiers: [{ upto, amount }] stored as jsonb (legacy numeric single amount supported). */
function serializeDeliveryChargesForDb(delivery_charges) {
  if (delivery_charges == null || delivery_charges === '') return null;
  if (typeof delivery_charges === 'number' && Number.isFinite(delivery_charges)) {
    return JSON.stringify([{ upto: null, amount: delivery_charges }]);
  }
  if (typeof delivery_charges === 'string') {
    const trimmed = delivery_charges.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return JSON.stringify(parsed);
      const num = parseFloat(parsed);
      if (!Number.isNaN(num)) return JSON.stringify([{ upto: null, amount: num }]);
      return null;
    } catch {
      const num = parseFloat(delivery_charges);
      if (!Number.isNaN(num)) return JSON.stringify([{ upto: null, amount: num }]);
      return null;
    }
  }
  if (Array.isArray(delivery_charges)) {
    const tiers = delivery_charges
      .filter((c) => c && c.amount != null && String(c.amount).trim() !== '')
      .map((c) => ({
        upto: c.upto != null && String(c.upto).trim() !== '' ? parseFloat(c.upto) : null,
        amount: parseFloat(c.amount) || 0,
      }));
    return tiers.length > 0 ? JSON.stringify(tiers) : null;
  }
  const num = parseFloat(delivery_charges);
  if (!Number.isNaN(num)) return JSON.stringify([{ upto: null, amount: num }]);
  return null;
}

function fieldSizeToM2(fieldSize, fieldSizeUnit) {
  const v = typeof fieldSize === 'string' ? parseFloat(fieldSize) : (fieldSize ?? 0);
  if (!Number.isFinite(v)) return null;
  const u = String(fieldSizeUnit || 'sqm').trim().toLowerCase();
  if (u === 'acres' || u === 'acre') return v * 4046.8564224;
  if (u === 'hectares' || u === 'hectare' || u === 'ha') return v * 10000;
  if (u === 'sqft' || u === 'sq ft' || u === 'sq. ft' || u === 'ft2' || u === 'ft²' || u === 'square feet') {
    return v * 0.092903;
  }
  return v;
}

/** Whole days until delivery (optional). Prefer over estimated_delivery_date when set. */
function parseEstimatedDeliveryDays(body) {
  if (!body || typeof body !== 'object') return null;
  const raw =
    body.estimated_delivery_days ??
    body.estimatedDeliveryDays ??
    body.deliveryDays ??
    null;
  if (raw == null || raw === '') return null;
  const n = parseInt(String(raw).trim(), 10);
  if (Number.isNaN(n) || n < 1) return null;
  return Math.min(n, 366);
}

/** Clamp sell-percent to 0–100. */
function clampSellPercent(raw) {
  if (raw == null || raw === '') return null;
  const n = parseFloat(raw);
  if (Number.isNaN(n)) return null;
  return Math.min(100, Math.max(0, n));
}

/**
 * Derive fields.quantity (sellable amount, same unit as total_production) and quantity_sell_percent.
 * Prefers explicit percent when total_production > 0; otherwise infers percent from legacy absolute quantity.
 */
function resolveQuantityAndSellPercent(body, existingRow = null) {
  const totalProd = parseFloat(
    body.total_production ?? body.totalProduction ?? existingRow?.total_production ?? ''
  );
  const hasTotal = Number.isFinite(totalProd) && totalProd > 0;

  const pctExplicit =
    body.quantity_sell_percent ?? body.quantitySellPercent ?? body.sellingAmountPercent ?? null;

  let sellPercent = clampSellPercent(pctExplicit);
  let qty =
    body.quantity != null && body.quantity !== ''
      ? parseFloat(body.quantity)
      : body.sellingAmount != null && body.sellingAmount !== ''
        ? parseFloat(body.sellingAmount)
        : null;

  if (sellPercent != null && hasTotal) {
    qty = totalProd * (sellPercent / 100);
  } else if (sellPercent == null && qty != null && !Number.isNaN(qty) && hasTotal) {
    sellPercent = (qty / totalProd) * 100;
  }

  if (qty != null && Number.isNaN(qty)) qty = null;
  if (sellPercent != null && Number.isNaN(sellPercent)) sellPercent = null;

  return { quantity: qty, quantity_sell_percent: sellPercent };
}

// Get fields: admin gets all (or by owner_id); regular users get only their own (owner_id = user.id)
router.get('/', async (req, res) => {
  try {
    const user = req.user;
    const isAdmin = user && (user.user_type === 'admin' || user.user_type === 'ADMIN');

    // Unauthenticated: require login so we know whom to filter for
    if (!user || !user.id) {
      return res.status(401).json({ error: 'Unauthorized', message: 'Authentication required to list fields' });
    }

    let query = "SELECT * FROM fields";
    const values = [];

    if (isAdmin) {
      // Admin may optionally filter by owner_id via query
      const { owner_id } = req.query;
      if (owner_id) {
        query += " WHERE owner_id = $1";
        values.push(owner_id);
      }
    } else {
      // Non-admin: only fields owned by the current user (user-centric)
      query += " WHERE owner_id = $1";
      values.push(user.id);
    }

    query += " ORDER BY created_at DESC NULLS LAST, id DESC";

    const result = await pool.query(query, values);
    await attachLastSeasonYield(result.rows);
    res.json(result.rows);
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

// Get all fields for map (discovery/browse/buy) - any authenticated user sees all.
// IMPORTANT: This endpoint is user-centric for ownership/rental flags:
// - is_own_field: true only when the field's owner_id matches the current user
// - is_rented_by_me: true only when there is an active rental for this user on that field
// - Filters out fields where harvest date has passed (for public map view)
router.get('/all', async (req, res) => {
  try {
    const user = req.user;
    if (!user || !user.id) {
      return res.status(401).json({ error: 'Unauthorized', message: 'Authentication required' });
    }

    // Same occupied_total_m2 rules as GET /:id/occupancy:
    // active buyer orders + active farmer rentals.
    const result = await pool.query(
      `SELECT inner_f.*,
              COALESCE(order_occ.occupied_total_m2, 0)::numeric AS occupied_total_m2
       FROM (
         SELECT
           f.*,
           (f.owner_id = $1) AS is_own_field,
           EXISTS (
             SELECT 1
             FROM rented_fields rf
             WHERE rf.field_id = f.id
               AND rf.renter_id = $1
               AND COALESCE(rf.status, 'active') = 'active'
               AND (rf.end_date IS NULL OR rf.end_date >= CURRENT_DATE)
           ) AS is_rented_by_me
         FROM fields f
         WHERE
           f.owner_id = $1
           OR
           (
             f.harvest_dates IS NULL
             OR f.harvest_dates = '[]'::jsonb
             OR (
               SELECT COUNT(*)::int
               FROM jsonb_array_elements(f.harvest_dates) AS hd
               WHERE (hd->>'date')::date >= CURRENT_DATE
             ) > 0
           )
       ) inner_f
       LEFT JOIN (
         SELECT occ.field_id,
                COALESCE(SUM(occ.area_m2), 0)::numeric AS occupied_total_m2
         FROM (
           SELECT o.field_id, o.quantity::numeric AS area_m2
           FROM orders o
           WHERE LOWER(COALESCE(o.status, '')) IN ('pending', 'active')
           UNION ALL
           SELECT rf.field_id, COALESCE(rf.area_rented, 0)::numeric AS area_m2
           FROM rented_fields rf
           WHERE LOWER(COALESCE(rf.status, 'active')) = 'active'
             AND (rf.end_date IS NULL OR rf.end_date >= CURRENT_DATE)
         ) occ
         GROUP BY occ.field_id
       ) order_occ ON order_occ.field_id = inner_f.id`,
      [user.id]
    );

    await attachGalleryToFieldRows(result.rows);
    await attachLastSeasonYield(result.rows);
    res.json(result.rows);
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

// Public endpoint - no authentication required
// Returns all fields with future harvest dates for public browsing
router.get('/public', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT 
         f.id,
         f.name,
         f.description,
         f.short_description,
         f.coordinates,
         f.location,
         f.image,
         f.farm_id,
         f.owner_id,
         f.field_size,
         f.field_size_unit,
         f.area_m2,
         f.available_area,
         f.total_area,
         f.weather,
         f.has_webcam,
         f.webcam_url,
         f.category,
         f.price,
         f.price_per_m2,
         f.unit,
         f.quantity,
         f.production_rate,
         f.production_rate_unit,
         f.harvest_dates,
         f.shipping_option,
         f.shipping_pickup,
         f.shipping_delivery,
         f.shipping_scope,
         f.shipping_destinations,
         f.delivery_charges,
         f.subcategory,
         f.available,
         f.available_for_buy,
         f.available_for_rent,
         f.rent_price_per_month,
         f.total_area_m2,
         f.available_area_m2,
         f.display_unit,
         f.total_production,
         f.total_production_unit,
         f.distribution_price,
         f.retail_price,
         f.app_fees,
         f.potential_income,
         f.rating,
         f.reviews,
         (SELECT COALESCE(json_agg(fi.image_url ORDER BY fi.sort_order), '[]'::json)
          FROM field_images fi WHERE fi.field_id = f.id) AS gallery_images,
         u.name AS farmer_name,
         (SELECT COALESCE(SUM(occ.area_m2), 0)::numeric
          FROM (
            SELECT o.quantity::numeric AS area_m2
            FROM orders o
            WHERE o.field_id = f.id
              AND LOWER(COALESCE(o.status, '')) IN ('pending', 'active')
            UNION ALL
            SELECT COALESCE(rf.area_rented, 0)::numeric AS area_m2
            FROM rented_fields rf
            WHERE rf.field_id = f.id
              AND LOWER(COALESCE(rf.status, 'active')) = 'active'
              AND (rf.end_date IS NULL OR rf.end_date >= CURRENT_DATE)
          ) occ) AS occupied_total_m2
       FROM fields f
       LEFT JOIN users u ON f.owner_id = u.id
       WHERE 
         -- Only show fields with future harvest dates
         (
           f.harvest_dates IS NULL 
           OR f.harvest_dates = '[]'::jsonb
           OR f.harvest_dates = 'null'::jsonb
           OR (
             SELECT COUNT(*)::int 
             FROM jsonb_array_elements(f.harvest_dates) AS hd 
             WHERE (hd->>'date')::date >= CURRENT_DATE
           ) > 0
         )
         AND f.available = true
       ORDER BY f.created_at DESC`
    );

    await attachLastSeasonYield(result.rows);
    res.json(result.rows);
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

// Get fields available for a farmer to rent (other owners' fields, available = true)
// Farmer-only: used for "Rent a field" flow
// Filters out fields where harvest date has passed
router.get('/available-to-rent', async (req, res) => {
  try {
    if (!req.user || !req.user.id) {
      return res.status(401).json({ error: 'Unauthorized', message: 'Authentication required' });
    }
    const userType = (req.user.user_type || '').toLowerCase();
    if (userType !== 'farmer') {
      return res.status(403).json({ error: 'Forbidden', message: 'Only farmers can rent fields' });
    }
    const result = await pool.query(
      `SELECT * FROM fields 
       WHERE owner_id != $1 
         AND (available IS NULL OR available = true) 
         AND available_for_rent = true
         AND (
           harvest_dates IS NULL 
           OR harvest_dates = '[]'::jsonb
           OR (
             SELECT COUNT(*)::int 
             FROM jsonb_array_elements(harvest_dates) AS hd 
             WHERE (hd->>'date')::date >= CURRENT_DATE
           ) > 0
         )
       ORDER BY name`,
      [req.user.id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

// --- Reviews, occupancy, gallery (paths must stay before generic GET /:id) ---

router.get('/:id/reviews', async (req, res) => {
  try {
    const { id } = req.params;
    const r = await pool.query(
      `SELECT fr.id, fr.rating, fr.comment, fr.created_at, fr.updated_at, fr.user_id,
              u.name AS user_name, u.profile_image_url AS user_profile_image_url
       FROM field_reviews fr
       JOIN users u ON u.id = fr.user_id
       WHERE fr.field_id = $1
       ORDER BY fr.created_at DESC`,
      [id]
    );
    res.json(r.rows);
  } catch (err) {
    console.error(err);
    res.status(500).send('Server Error');
  }
});

router.post('/:id/reviews', async (req, res) => {
  try {
    if (!req.user || !req.user.id) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const { id } = req.params;
    const rating = parseInt(req.body.rating, 10);
    const comment = typeof req.body.comment === 'string' ? req.body.comment : '';
    if (!Number.isFinite(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ error: 'rating must be 1–5' });
    }
    const field = await pool.query('SELECT id, owner_id FROM fields WHERE id = $1', [id]);
    if (!field.rows.length) return res.status(404).json({ error: 'Field not found' });
    if (String(field.rows[0].owner_id) === String(req.user.id)) {
      return res.status(403).json({ error: 'You cannot review your own field' });
    }
    const ins = await pool.query(
      `INSERT INTO field_reviews (field_id, user_id, rating, comment)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (field_id, user_id) DO UPDATE SET
         rating = EXCLUDED.rating,
         comment = EXCLUDED.comment,
         updated_at = now()
       RETURNING *`,
      [id, req.user.id, rating, comment]
    );
    res.status(201).json(ins.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to save review' });
  }
});

/** Rented m² from non-cancelled orders; split for current user vs other renters */
router.get('/:id/occupancy', async (req, res) => {
  try {
    const { id } = req.params;
    const selectedHarvestDate = req.query.selected_harvest_date
      ? normalizeHarvestDateKey(req.query.selected_harvest_date)
      : null;
    if (selectedHarvestDate && !/^\d{4}-\d{2}-\d{2}$/.test(selectedHarvestDate)) {
      return res.status(400).json({ error: 'selected_harvest_date must be YYYY-MM-DD' });
    }
    const field = await pool.query(
      'SELECT id, total_area, total_area_m2, area_m2 FROM fields WHERE id = $1',
      [id]
    );
    if (!field.rows.length) return res.status(404).json({ error: 'Field not found' });
    const row = field.rows[0];
    const totalRaw = row.total_area ?? row.total_area_m2 ?? row.area_m2;
    const totalArea = totalRaw != null ? parseFloat(totalRaw) : null;

    const uid = req.user && req.user.id ? req.user.id : null;
    const occ = await pool.query(
      `SELECT
         COALESCE(SUM(src.area_m2), 0)::numeric AS occupied_total,
         COALESCE(SUM(CASE WHEN src.is_mine THEN src.area_m2 ELSE 0 END), 0)::numeric AS my_m2
       FROM (
         SELECT
           o.quantity::numeric AS area_m2,
           ($2::uuid IS NOT NULL AND o.buyer_id = $2) AS is_mine
         FROM orders o
         WHERE o.field_id = $1
           AND LOWER(COALESCE(o.status, '')) IN ('pending', 'active', 'shipped')
           AND (
             $3::text IS NULL
             OR LEFT(BTRIM(o.selected_harvest_date::text), 10) = $3::text
           )
         UNION ALL
         SELECT
           COALESCE(rf.area_rented, 0)::numeric AS area_m2,
           ($2::uuid IS NOT NULL AND rf.renter_id = $2) AS is_mine
         FROM rented_fields rf
         WHERE rf.field_id = $1
           AND LOWER(COALESCE(rf.status, 'active')) = 'active'
           AND (rf.end_date IS NULL OR rf.end_date >= CURRENT_DATE)
           AND $3::text IS NULL
      ) src`,
      [id, uid, selectedHarvestDate]
    );
    let occupied_total = parseFloat(occ.rows[0].occupied_total) || 0;
    const my_m2 = parseFloat(occ.rows[0].my_m2) || 0;
    const others_m2 = Math.max(0, occupied_total - my_m2);
    const avail = Number.isFinite(totalArea) ? Math.max(0, totalArea - occupied_total) : null;

    res.json({
      field_id: id,
      total_area_m2: Number.isFinite(totalArea) ? totalArea : null,
      occupied_total_m2: occupied_total,
      my_rented_m2: my_m2,
      others_rented_m2: others_m2,
      available_m2: avail,
      selected_harvest_date: selectedHarvestDate,
    });
  } catch (err) {
    console.error(err);
    res.status(500).send('Server Error');
  }
});

router.put('/:id/gallery-images', async (req, res) => {
  try {
    if (!req.user || !req.user.id) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const { id } = req.params;
    const urls = req.body.urls ?? req.body.gallery_image_urls ?? [];
    if (!Array.isArray(urls)) {
      return res.status(400).json({ error: 'urls must be an array' });
    }
    const field = await pool.query('SELECT id, owner_id FROM fields WHERE id = $1', [id]);
    if (!field.rows.length) return res.status(404).json({ error: 'Field not found' });
    const isAdmin = String(req.user.user_type || '').toLowerCase() === 'admin';
    if (String(field.rows[0].owner_id) !== String(req.user.id) && !isAdmin) {
      return res.status(403).json({ error: 'Only the field owner can update gallery images' });
    }
    await replaceFieldGalleryImages(id, urls);
    const { rows } = await pool.query(
      `SELECT COALESCE(json_agg(image_url ORDER BY sort_order), '[]'::json) AS gallery_images
       FROM field_images WHERE field_id = $1`,
      [id]
    );
    res.json({ gallery_images: rows[0]?.gallery_images || [] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update gallery' });
  }
});

router.put('/:id/short-description', async (req, res) => {
  try {
    if (!req.user || !req.user.id) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const { id } = req.params;
    const raw = req.body.short_description ?? req.body.shortDescription;
    let val = raw == null || raw === '' ? null : String(raw).trim();
    if (val === '') val = null;
    if (val && val.length > 500) val = val.slice(0, 500);

    const field = await pool.query('SELECT id, owner_id FROM fields WHERE id = $1', [id]);
    if (!field.rows.length) return res.status(404).json({ error: 'Field not found' });
    const isAdmin = String(req.user.user_type || '').toLowerCase() === 'admin';
    if (String(field.rows[0].owner_id) !== String(req.user.id) && !isAdmin) {
      return res.status(403).json({ error: 'Only the field owner can update the short description' });
    }
    await pool.query('UPDATE fields SET short_description = $1 WHERE id = $2', [val, id]);
    res.json({ short_description: val });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update short description' });
  }
});

// Harvest declarations for this field (farmer: own field, admin: any)
router.get('/:id/harvest-declarations', async (req, res) => {
  try {
    const { id: fieldId } = req.params;
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const field = await pool.query('SELECT id, owner_id, farm_id FROM fields WHERE id = $1', [fieldId]);
    if (!field.rows.length) {
      return res.status(404).json({ error: 'Field not found' });
    }
    const { owner_id: ownerId } = field.rows[0];
    const isAdmin = String(user.user_type || '').toLowerCase() === 'admin';
    if (!isAdmin && String(ownerId) !== String(user.id)) {
      return res.status(403).json({ error: 'Access denied' });
    }
    const { rows } = await pool.query(
      `SELECT h.id, h.quantity, h.unit, h.notes, h.order_id, h.created_at
       FROM field_harvest_declarations h
       WHERE h.field_id = $1
       ORDER BY h.created_at DESC
       LIMIT 200`,
      [fieldId]
    );
    return res.json(rows);
  } catch (err) {
    console.error(err);
    if (err.code === '42P01') {
      return res.status(500).json({ error: 'Harvest history is not available yet (run database migrations).' });
    }
    return res.status(500).json({ error: 'Server error' });
  }
});

/** Field harvest workflow: declare total harvest → distribute to renters */
router.post('/:id/complete-harvest', async (req, res) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'Authentication required' });
    const isAdmin = String(user.user_type || '').toLowerCase() === 'admin';
    const { total_quantity, totalQuantity, unit, notes } = req.body || {};
    const result = await completeFieldHarvest(req.params.id, user.id, isAdmin, {
      totalQuantity: total_quantity ?? totalQuantity,
      unit,
      notes,
    });
    if (result.error) return res.status(result.status || 400).json({ error: result.error });
    return res.status(201).json(result);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: err.message || 'Server error' });
  }
});

/** List harvested/shipped field again for a new season (minimal commercial refresh). */
router.post('/:id/list-again', async (req, res) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'Authentication required' });
    const isAdmin = String(user.user_type || '').toLowerCase() === 'admin';
    const result = await listAgainField(req.params.id, user.id, isAdmin, req.body || {});
    if (result.error) return res.status(result.status || 400).json({ error: result.error });
    return res.json(result);
  } catch (err) {
    console.error(err);
    if (err.code === '42P01') {
      return res.status(500).json({ error: 'Harvest workflow tables missing. Run migration 052_field_harvest_workflow.sql.' });
    }
    return res.status(500).json({ error: err.message || 'Server error' });
  }
});

/** Mark field as shipped; syncs related orders to shipped */
router.post('/:id/mark-shipped', async (req, res) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'Authentication required' });
    const isAdmin = String(user.user_type || '').toLowerCase() === 'admin';
    const result = await markFieldShipped(req.params.id, user.id, isAdmin);
    if (result.error) return res.status(result.status || 400).json({ error: result.error });
    return res.json(result);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: err.message || 'Server error' });
  }
});

/** Harvest events + per-renter allocations for a field */
router.get('/:id/harvest-events', async (req, res) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'Authentication required' });
    const isAdmin = String(user.user_type || '').toLowerCase() === 'admin';
    const result = await listHarvestEventsForField(req.params.id, user.id, isAdmin);
    if (result.error) return res.status(result.status || 400).json({ error: result.error });
    return res.json(result);
  } catch (err) {
    console.error(err);
    if (err.code === '42P01') {
      return res.status(500).json({ error: 'Run migration 052_field_harvest_workflow.sql' });
    }
    return res.status(500).json({ error: 'Server error' });
  }
});

// Get a single field by ID
router.get('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const field = await pool.query("SELECT * FROM fields WHERE id = $1", [id]);
    if (field.rows.length === 0) {
      return res.status(404).json({ msg: 'Field not found' });
    }
    await attachGalleryToFieldRows(field.rows);
    await attachLastSeasonYield(field.rows);
    res.json(field.rows[0]);
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

// Create a new field
router.post('/', async (req, res) => {
  try {
    console.log('Creating field with data:', req.body);

    // Extract all fields that can be stored in the unified fields table
    const {
      name,
      description,
      short_description,
      shortDescription,
      gallery_image_urls,
      galleryImages,
      coordinates,
      location,
      image,
      farm_id,
      farmId,
      owner_id,
      field_size,
      field_size_unit,
      area_m2,
      available_area,
      total_area,
      weather,
      has_webcam,
      webcam_url,
      is_own_field = true,
      category,
      subcategory,
      price,
      price_per_m2,
      unit,
      quantity,
      farmer_name,
      available = true,
      rating = 0.0,
      reviews = 0,
      production_rate,
      production_rate_unit,
      harvest_dates,
      shipping_option,
      delivery_charges,
      available_for_buy,
      available_for_rent,
      rent_price_per_month,
      rent_duration_monthly,
      rent_duration_quarterly,
      rent_duration_yearly,
      total_production,
      total_production_unit,
      totalProductionUnit,
      distribution_price,
      retail_price,
      virtual_production_rate,
      virtual_cost_per_unit,
      potential_income,
      user_virtual_rent,
      shipping_scope,
      shipping_pickup,
      shipping_delivery,
      total_area_m2,
      available_area_m2,
      display_unit,
      estimated_delivery_date,
      deliveryTime,
      delivery_time,
    } = req.body;

    const resolvedFarmId = farm_id ?? farmId ?? null;
    if (
      resolvedFarmId == null ||
      (typeof resolvedFarmId === 'string' && resolvedFarmId.trim() === '')
    ) {
      return res.status(400).json({
        error: 'farm_id is required',
        message:
          'Every field must belong to a farm. Create a farm in My Farms, then create or edit the field and pick that farm.',
      });
    }
    if (owner_id) {
      const farmOwn = await pool.query(
        'SELECT 1 FROM farms WHERE id = $1 AND owner_id = $2 LIMIT 1',
        [resolvedFarmId, owner_id]
      );
      if (farmOwn.rows.length === 0) {
        return res.status(400).json({
          error: 'Invalid farm_id',
          message: 'The selected farm must belong to the same owner as this field.',
        });
      }
    }

    // Validation: if available_for_rent then require rent_price_per_month and at least one duration
    const availRent = available_for_rent === true || available_for_rent === 'true';
    if (availRent) {
      const priceOk = rent_price_per_month != null && rent_price_per_month !== '' && !isNaN(parseFloat(rent_price_per_month));
      const anyDuration = rent_duration_monthly === true || rent_duration_monthly === 'true' ||
        rent_duration_quarterly === true || rent_duration_quarterly === 'true' ||
        rent_duration_yearly === true || rent_duration_yearly === 'true';
      if (!priceOk || !anyDuration) {
        return res.status(400).json({
          error: 'When "available for rent" is enabled, rent price per month and at least one rent duration (monthly, quarterly, yearly) are required'
        });
      }
    }

    // Stringify JSON fields if they exist
    const coordinatesJson = serializeJsonbParam(coordinates);
    const harvestDatesJson = serializeJsonbParam(harvest_dates);

    // Convert numeric fields to proper types
    const numericFieldSize = field_size ? parseFloat(field_size) : null;
    const computedAreaM2 = fieldSizeToM2(field_size, field_size_unit);
    const numericAreaM2 = area_m2 != null && area_m2 !== '' ? parseFloat(area_m2) : computedAreaM2;
    const numericAvailableArea = available_area != null && available_area !== ''
      ? parseFloat(available_area)
      : computedAreaM2;
    const numericTotalArea = total_area != null && total_area !== ''
      ? parseFloat(total_area)
      : computedAreaM2;
    const numericPrice = price ? parseFloat(price) : null;
    const numericPricePerM2 = price_per_m2 ? parseFloat(price_per_m2) : null;
    const numericTotalProduction = total_production ? parseFloat(total_production) : null;
    const sellResolved = resolveQuantityAndSellPercent(
      { ...req.body, total_production: numericTotalProduction ?? total_production },
      null
    );
    const numericQuantity = sellResolved.quantity;
    const numericQuantitySellPercent = sellResolved.quantity_sell_percent;
    const numericRating = rating ? parseFloat(rating) : 0.0;
    const numericProductionRate = production_rate ? parseFloat(production_rate) : null;
    const numericDistributionPrice = distribution_price ? parseFloat(distribution_price) : null;
    const numericRetailPrice = retail_price ? parseFloat(retail_price) : null;
    const numericVirtualProd = virtual_production_rate ? parseFloat(virtual_production_rate) : null;
    const numericVirtualCost = virtual_cost_per_unit ? parseFloat(virtual_cost_per_unit) : null;
    const numericPotentialIncome = potential_income ? parseFloat(potential_income) : null;
    const numericUserRent = user_virtual_rent ? parseFloat(user_virtual_rent) : null;
    const numericRentPrice = rent_price_per_month != null && rent_price_per_month !== '' ? parseFloat(rent_price_per_month) : null;
    const bool = (v) => v === true || v === 'true';
    const availBuy = available_for_buy !== false && available_for_buy !== 'false';
    const availRentVal = bool(available_for_rent);
    const rentMonthly = bool(rent_duration_monthly);
    const rentQuarterly = bool(rent_duration_quarterly);
    const rentYearly = bool(rent_duration_yearly);
    const numericTotalAreaM2 = total_area_m2 != null && total_area_m2 !== ''
      ? parseFloat(total_area_m2)
      : computedAreaM2;
    const numericAvailableAreaM2 = available_area_m2 != null && available_area_m2 !== ''
      ? parseFloat(available_area_m2)
      : computedAreaM2;

    const deliveryChargesJson = serializeDeliveryChargesForDb(delivery_charges);

    const shortDescVal = short_description != null ? short_description : shortDescription;
    const numericEstimatedDeliveryDays = parseEstimatedDeliveryDays(req.body);
    const estimatedDeliveryYmdFinal =
      numericEstimatedDeliveryDays != null
        ? null
        : parseEstimatedDeliveryDate({
            estimated_delivery_date,
            estimatedDeliveryDate: req.body.estimatedDeliveryDate,
            delivery_time,
            deliveryTime,
          });

    const shippingDestinationsArr = parseShippingDestinationsBody(req.body);
    const shippingScopeForInsert = deriveShippingScopeFromDestinations(
      shippingDestinationsArr,
      shipping_scope ?? 'Global'
    );
    const shippingDestinationsJson = serializeJsonbParam(shippingDestinationsArr) ?? '[]';

    const totalProdUnitNorm = normalizeTotalProductionUnit(
      total_production_unit ?? totalProductionUnit ?? 'kg'
    );
    const productionRateUnitStored =
      production_rate_unit && String(production_rate_unit).trim()
        ? String(production_rate_unit).trim()
        : productionRateUnitFromTotalUnit(totalProdUnitNorm);

    const displayUnitStored =
      display_unit && String(display_unit).trim()
        ? String(display_unit).trim()
        : (field_size_unit && String(field_size_unit).trim() ? String(field_size_unit).trim() : null);

    const result = await pool.query(
      `INSERT INTO fields (
        name, description, short_description, coordinates, location, image, farm_id, owner_id, 
        field_size, field_size_unit, area_m2, available_area, total_area, 
        weather, has_webcam, webcam_url, is_own_field, category, subcategory, price, price_per_m2, 
        unit, quantity, farmer_name, available, rating, reviews, 
        production_rate, production_rate_unit, harvest_dates, shipping_option, delivery_charges,
        estimated_delivery_date,
        estimated_delivery_days,
        available_for_buy, available_for_rent, rent_price_per_month, rent_duration_monthly, rent_duration_quarterly, rent_duration_yearly,
        total_production, total_production_unit, distribution_price, retail_price, virtual_production_rate, virtual_cost_per_unit, app_fees, potential_income, user_virtual_rent,
        total_area_m2, available_area_m2, display_unit, shipping_destinations, shipping_scope, shipping_pickup, shipping_delivery,
        quantity_sell_percent

        ) 
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30::jsonb, $31, $32::jsonb, $33, $34, $35, $36, $37, $38, $39, $40, $41, $42, $43, $44, $45, $46, $47, $48, $49, $50, $51, $52, $53::jsonb, $54, $55, $56, $57) 
       RETURNING *`,
      [
        name, description, shortDescVal ?? null, coordinatesJson, location, image, resolvedFarmId, owner_id,
        numericFieldSize, field_size_unit, numericAreaM2, numericAvailableArea, numericTotalArea,
        weather, has_webcam, webcam_url, is_own_field, category, subcategory, numericPrice, numericPricePerM2,
        unit, numericQuantity, farmer_name, available, numericRating, reviews,
        numericProductionRate, productionRateUnitStored, harvestDatesJson, shipping_option, deliveryChargesJson,
        estimatedDeliveryYmdFinal,
        numericEstimatedDeliveryDays,
        availBuy, availRentVal, numericRentPrice, rentMonthly, rentQuarterly, rentYearly,
        numericTotalProduction, totalProdUnitNorm, numericDistributionPrice, numericRetailPrice, numericVirtualProd, numericVirtualCost, null, numericPotentialIncome, numericUserRent
        , numericTotalAreaM2, numericAvailableAreaM2, displayUnitStored, shippingDestinationsJson, shippingScopeForInsert, shipping_pickup, shipping_delivery,
        numericQuantitySellPercent
      ]
    );

    const created = result.rows[0];
    const galleryUrls = Array.isArray(gallery_image_urls)
      ? gallery_image_urls
      : (Array.isArray(galleryImages) ? galleryImages : []);
    if (galleryUrls.length && created?.id) {
      try {
        await replaceFieldGalleryImages(created.id, galleryUrls);
      } catch (e) {
        console.error('Gallery insert failed:', e);
      }
    }
    await attachGalleryToFieldRows([created]);
    res.status(201).json(created);
  } catch (error) {
    console.error('Error creating field:', error);
    console.error('Error details:', error.message);
    console.error('Error stack:', error.stack);
    res.status(500).json({ error: 'Failed to create field', details: error.message });
  }
});

// Map camelCase (frontend) to snake_case (DB) for update body
function mapBodyToRow(body) {
  const out = {};
  if (!body || typeof body !== 'object') return out;
  const map = {
    productName: 'name',
    shippingScope: 'shipping_scope',
    shippingDestinations: 'shipping_destinations',
    harvestDates: 'harvest_dates',
    farmId: 'farm_id',
    fieldSize: 'field_size',
    fieldSizeUnit: 'field_size_unit',
    productionRate: 'production_rate',
    productionRateUnit: 'production_rate_unit',
    quantitySellPercent: 'quantity_sell_percent',
    sellingPrice: 'price',
    deliveryCharges: 'delivery_charges',
    hasWebcam: 'has_webcam',
    webcamUrl: 'webcam_url',
    shippingOption: 'shipping_option',
    totalProduction: 'total_production',
    totalProductionUnit: 'total_production_unit',
    distributionPrice: 'distribution_price',
    retailPrice: 'retail_price',
    virtualProductionRate: 'virtual_production_rate',
    virtualCostPerUnit: 'virtual_cost_per_unit',
    potentialIncome: 'potential_income',
    userVirtualRent: 'user_virtual_rent',
    shortDescription: 'short_description',
    estimatedDeliveryDays: 'estimated_delivery_days',
    deliveryDays: 'estimated_delivery_days',
    deliveryTime: 'estimated_delivery_date',
    delivery_time: 'estimated_delivery_date',
    estimatedDeliveryDate: 'estimated_delivery_date',
  };
  for (const [camel, snake] of Object.entries(map)) {
    if (body[camel] !== undefined) out[snake] = body[camel];
  }
  return out;
}

function toComparableNumber(value) {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : parseFloat(String(value).replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

function numericFieldChanged(nextValue, existingValue) {
  const next = toComparableNumber(nextValue);
  const existing = toComparableNumber(existingValue);
  if (next == null && existing == null) return false;
  return next !== existing;
}

function normalizeHarvestDateKey(value) {
  if (!value) return '';
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(value).trim();
  if (!s) return '';
  // Prefer local calendar day for timestamptz-like strings (avoids off-by-one vs field harvest slots)
  if (s.includes('T') || /\d{4}-\d{2}-\d{2} /.test(s)) {
    const parsed = new Date(s);
    if (!Number.isNaN(parsed.getTime())) {
      const y = parsed.getFullYear();
      const m = String(parsed.getMonth() + 1).padStart(2, '0');
      const d = String(parsed.getDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
  }
  const match = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : s;
}

function normalizeHarvestDateEntryForLock(entry) {
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const keepSamePriceRaw = entry.keepSamePrice ?? entry.useSamePrice;
    const sellingPrice = toComparableNumber(
      entry.sellingPrice ??
      entry.customSellingPrice ??
      entry.custom_price ??
      entry.customPrice ??
      entry.price
    );
    const keepSamePrice =
      keepSamePriceRaw == null
        ? sellingPrice == null
        : !(String(keepSamePriceRaw).trim().toLowerCase() === 'false' || String(keepSamePriceRaw).trim() === '0');
    return {
      date: normalizeHarvestDateKey(entry.date),
      keepSamePrice,
      sellingPrice: keepSamePrice ? null : sellingPrice,
    };
  }
  return {
    date: normalizeHarvestDateKey(entry),
    keepSamePrice: true,
    sellingPrice: null,
  };
}

function normalizeHarvestDateMap(list) {
  const map = new Map();
  if (!Array.isArray(list)) return map;
  list.forEach((entry) => {
    const normalized = normalizeHarvestDateEntryForLock(entry);
    if (normalized.date) map.set(normalized.date, normalized);
  });
  return map;
}

function harvestEntryUsesSharedPrice(entry) {
  return !entry || entry.keepSamePrice !== false || entry.sellingPrice == null;
}

function harvestEntryProtectedFieldsChanged(existingEntry, nextEntry) {
  if (!existingEntry && !nextEntry) return false;
  if (!existingEntry || !nextEntry) return true;
  return (
    harvestEntryUsesSharedPrice(existingEntry) !== harvestEntryUsesSharedPrice(nextEntry) ||
    numericFieldChanged(nextEntry.sellingPrice, existingEntry.sellingPrice)
  );
}

// Update a field (merges req.body with existing row so partial updates don't null out required columns)
router.put('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await pool.query('SELECT * FROM fields WHERE id = $1', [id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'Field not found' });
    }
    const mapped = mapBodyToRow(req.body);
    const row = { ...existing.rows[0], ...mapped, ...req.body };
    const existingRow = existing.rows[0];
    const nextHarvestDates = mapped.harvest_dates ?? req.body.harvest_dates ?? req.body.harvestDates ?? existingRow.harvest_dates;
    const existingHarvestDateMap = normalizeHarvestDateMap(existingRow.harvest_dates);
    const nextHarvestDateMap = normalizeHarvestDateMap(nextHarvestDates);

    const attemptsPriceChange =
      numericFieldChanged(mapped.price ?? req.body.price ?? req.body.sellingPrice, existingRow.price) ||
      numericFieldChanged(mapped.distribution_price ?? req.body.distribution_price ?? req.body.distributionPrice, existingRow.distribution_price) ||
      numericFieldChanged(mapped.retail_price ?? req.body.retail_price ?? req.body.retailPrice, existingRow.retail_price) ||
      numericFieldChanged(req.body.price_per_m2 ?? req.body.pricePerM2, existingRow.price_per_m2);

    const blockingOrderRes = await pool.query(
      `SELECT id, selected_harvest_date
         FROM orders
        WHERE field_id = $1
          AND LOWER(COALESCE(status, '')) NOT IN ('cancelled', 'completed')
        ORDER BY created_at DESC`,
      [id]
    );
    const blockingOrders = blockingOrderRes.rows;

    if (blockingOrders.length > 0) {
      for (const blockingOrder of blockingOrders) {
        const orderHarvestDate = normalizeHarvestDateKey(blockingOrder.selected_harvest_date);
        if (!orderHarvestDate) {
          if (attemptsPriceChange) {
            return res.status(409).json({
              error: 'This field already has an open order without a locked harvest date. Shared price changes are locked until those orders are completed or cancelled.',
            });
          }
          continue;
        }

        const existingEntry = existingHarvestDateMap.get(orderHarvestDate);
        const nextEntry = nextHarvestDateMap.get(orderHarvestDate);

        if (harvestEntryProtectedFieldsChanged(existingEntry, nextEntry)) {
          return res.status(409).json({
            error: `Harvest date ${orderHarvestDate} already has an open order. Its app selling price settings cannot be changed until those orders are completed or cancelled.`,
          });
        }

        if (attemptsPriceChange && harvestEntryUsesSharedPrice(nextEntry)) {
          return res.status(409).json({
            error: `Harvest date ${orderHarvestDate} already has an open order and still uses the shared app selling price. Update that price only after the open orders are completed or cancelled.`,
          });
        }
      }
    }

    // Use existing values when merged value is null/undefined so we never violate NOT NULL
    const {
      name: _name,
      description: _description,
      coordinates: _coordinates,
      location: _location,
      image: _image,
      farm_id: _farm_id,
      field_size: _field_size,
      field_size_unit: _field_size_unit,
      area_m2: _area_m2,
      available_area: _available_area,
      total_area: _total_area,
      weather: _weather,
      has_webcam: _has_webcam,
      webcam_url: _webcam_url,
      is_own_field: _is_own_field,
      category: _category,
      subcategory: _subcategory,
      price: _price,
      price_per_m2: _price_per_m2,
      unit: _unit,
      quantity: _quantity,
      farmer_name: _farmer_name,
      available: _available,
      rating: _rating,
      reviews: _reviews,
      production_rate: _production_rate,
      production_rate_unit: _production_rate_unit,
      harvest_dates: _harvest_dates,
      shipping_option: _shipping_option,
      delivery_charges: _delivery_charges,
      owner_id: _owner_id,
      available_for_buy: _available_for_buy,
      available_for_rent: _available_for_rent,
      rent_price_per_month: _rent_price_per_month,
      rent_duration_monthly: _rent_duration_monthly,
      rent_duration_quarterly: _rent_duration_quarterly,
      rent_duration_yearly: _rent_duration_yearly,
      total_production: _total_production,
      total_production_unit: _total_production_unit,
      distribution_price: _distribution_price,
      retail_price: _retail_price,
      virtual_production_rate: _virtual_production_rate,
      virtual_cost_per_unit: _virtual_cost_per_unit,
      potential_income: _potential_income,
      user_virtual_rent: _user_virtual_rent,
      shipping_scope: _shipping_scope,
      shipping_pickup: _shipping_pickup,
      shipping_delivery: _shipping_delivery,
      shipping_destinations: _shipping_destinations,
    } = row;

    const name = _name ?? existingRow.name;
    const description = _description ?? existingRow.description;
    const coordinates = _coordinates ?? existingRow.coordinates;
    const location = _location ?? existingRow.location;
    const image = _image ?? existingRow.image;
    const farm_id = _farm_id ?? existingRow.farm_id;
    const field_size = _field_size ?? existingRow.field_size;
    const field_size_unit = _field_size_unit ?? existingRow.field_size_unit;
    const area_m2 = _area_m2 ?? existingRow.area_m2;
    const available_area = _available_area ?? existingRow.available_area;
    const total_area = _total_area ?? existingRow.total_area;
    const weather = _weather ?? existingRow.weather;
    const has_webcam = _has_webcam ?? existingRow.has_webcam;
    const webcam_url = _webcam_url ?? existingRow.webcam_url;
    const is_own_field = _is_own_field ?? existingRow.is_own_field;
    const category = _category ?? existingRow.category;
    const subcategory = _subcategory ?? existingRow.subcategory;
    const price = _price ?? existingRow.price;
    const price_per_m2 = _price_per_m2 ?? existingRow.price_per_m2;
    const unit = _unit ?? existingRow.unit;
    const quantity = _quantity ?? existingRow.quantity;
    const farmer_name = _farmer_name ?? existingRow.farmer_name;
    const available = _available ?? existingRow.available;
    const rating = _rating ?? existingRow.rating;
    const reviews = _reviews ?? existingRow.reviews;
    const production_rate = _production_rate ?? existingRow.production_rate;
    const harvest_dates = _harvest_dates ?? existingRow.harvest_dates;
    const shipping_option = _shipping_option ?? existingRow.shipping_option;
    const delivery_charges = _delivery_charges ?? existingRow.delivery_charges;
    const owner_id = _owner_id ?? existingRow.owner_id;
    const available_for_buy = _available_for_buy ?? existingRow.available_for_buy;
    const available_for_rent = _available_for_rent ?? existingRow.available_for_rent;
    const rent_price_per_month = _rent_price_per_month ?? existingRow.rent_price_per_month;
    const rent_duration_monthly = _rent_duration_monthly ?? existingRow.rent_duration_monthly;
    const rent_duration_quarterly = _rent_duration_quarterly ?? existingRow.rent_duration_quarterly;
    const rent_duration_yearly = _rent_duration_yearly ?? existingRow.rent_duration_yearly;
    const total_production = _total_production ?? existingRow.total_production;
    const total_prod_unit_final = normalizeTotalProductionUnit(
      _total_production_unit ?? existingRow.total_production_unit ?? 'kg'
    );
    const production_rate_unit_final = productionRateUnitFromTotalUnit(total_prod_unit_final);
    const distribution_price = _distribution_price ?? existingRow.distribution_price;
    const retail_price = _retail_price ?? existingRow.retail_price;
    const virtual_production_rate = _virtual_production_rate ?? existingRow.virtual_production_rate;
    const virtual_cost_per_unit = _virtual_cost_per_unit ?? existingRow.virtual_cost_per_unit;
    const potential_income = _potential_income ?? existingRow.potential_income;
    const user_virtual_rent = _user_virtual_rent ?? existingRow.user_virtual_rent;
    const shipping_scope_merged = _shipping_scope ?? existingRow.shipping_scope;

    const sellResolvedPut = resolveQuantityAndSellPercent(
      {
        total_production,
        quantity,
        quantitySellPercent:
          Object.prototype.hasOwnProperty.call(req.body, 'quantitySellPercent') ||
          Object.prototype.hasOwnProperty.call(req.body, 'quantity_sell_percent')
            ? (req.body.quantitySellPercent ?? req.body.quantity_sell_percent)
            : existingRow.quantity_sell_percent,
        sellingAmount: Object.prototype.hasOwnProperty.call(req.body, 'sellingAmount')
          ? req.body.sellingAmount
          : undefined,
      },
      existingRow
    );
    const quantityForUpdate =
      sellResolvedPut.quantity != null && !Number.isNaN(sellResolvedPut.quantity)
        ? sellResolvedPut.quantity
        : quantity != null && quantity !== ''
          ? parseFloat(quantity)
          : parseFloat(existingRow.quantity);
    const quantitySellPercentForUpdate = sellResolvedPut.quantity_sell_percent;

    const deliveryDaysTouched =
      Object.prototype.hasOwnProperty.call(req.body, 'estimated_delivery_days') ||
      Object.prototype.hasOwnProperty.call(req.body, 'estimatedDeliveryDays') ||
      Object.prototype.hasOwnProperty.call(req.body, 'deliveryDays');

    const deliveryDateTouched =
      Object.prototype.hasOwnProperty.call(req.body, 'deliveryTime') ||
      Object.prototype.hasOwnProperty.call(req.body, 'delivery_time') ||
      Object.prototype.hasOwnProperty.call(req.body, 'estimated_delivery_date') ||
      Object.prototype.hasOwnProperty.call(req.body, 'estimatedDeliveryDate');

    let estimated_delivery_days_val;
    if (deliveryDaysTouched) {
      estimated_delivery_days_val = parseEstimatedDeliveryDays(req.body);
    } else {
      estimated_delivery_days_val = existingRow.estimated_delivery_days ?? null;
    }

    let estimated_delivery_date_val;
    if (estimated_delivery_days_val != null) {
      estimated_delivery_date_val = null;
    } else if (deliveryDateTouched) {
      estimated_delivery_date_val = parseEstimatedDeliveryDate(req.body);
    } else {
      estimated_delivery_date_val = existingRow.estimated_delivery_date ?? null;
    }

    const shippingDestTouched =
      Object.prototype.hasOwnProperty.call(req.body, 'shipping_destinations') ||
      Object.prototype.hasOwnProperty.call(req.body, 'shippingDestinations');

    let shipping_destinations_val;
    if (shippingDestTouched) {
      shipping_destinations_val = parseShippingDestinationsBody(req.body);
    } else {
      const ex = existingRow.shipping_destinations;
      if (Array.isArray(ex)) shipping_destinations_val = ex;
      else if (typeof ex === 'string') {
        try {
          shipping_destinations_val = JSON.parse(ex);
        } catch {
          shipping_destinations_val = [];
        }
      } else if (ex && typeof ex === 'object') shipping_destinations_val = ex;
      else shipping_destinations_val = [];
    }
    if (!Array.isArray(shipping_destinations_val)) shipping_destinations_val = [];

    const shipping_scope_touched =
      Object.prototype.hasOwnProperty.call(req.body, 'shipping_scope') ||
      Object.prototype.hasOwnProperty.call(req.body, 'shippingScope');

    let shipping_scope_val;
    if (shippingDestTouched) {
      shipping_scope_val = deriveShippingScopeFromDestinations(
        shipping_destinations_val,
        shipping_scope_merged ?? 'Global'
      );
    } else if (shipping_scope_touched) {
      const s = String(shipping_scope_merged || 'Global').trim();
      shipping_scope_val = ['City', 'Country', 'Global'].includes(s) ? s : 'Global';
    } else {
      shipping_scope_val = existingRow.shipping_scope ?? 'Global';
    }

    const bool = (v) => v === true || v === 'true';
    const shipping_pickup_val = bool(_shipping_pickup ?? existingRow.shipping_pickup);
    const shipping_delivery_val = bool(_shipping_delivery ?? existingRow.shipping_delivery);

    const availRent = available_for_rent === true || available_for_rent === 'true';
    if (availRent) {
      const priceOk = rent_price_per_month != null && rent_price_per_month !== '' && !isNaN(parseFloat(rent_price_per_month));
      const anyDuration = rent_duration_monthly === true || rent_duration_monthly === 'true' ||
        rent_duration_quarterly === true || rent_duration_quarterly === 'true' ||
        rent_duration_yearly === true || rent_duration_yearly === 'true';
      if (!priceOk || !anyDuration) {
        return res.status(400).json({
          error: 'When "available for rent" is enabled, rent price per month and at least one rent duration (monthly, quarterly, yearly) are required'
        });
      }
    }

    // const bool = (v) => v === true || v === 'true';
    const numericRentPrice = rent_price_per_month != null && rent_price_per_month !== '' ? parseFloat(rent_price_per_month) : null;

    const coordinatesJson = serializeJsonbParam(coordinates);
    const harvestDatesJson = serializeJsonbParam(harvest_dates);
    const deliveryChargesJsonUpdate =
      delivery_charges !== undefined
        ? serializeDeliveryChargesForDb(delivery_charges)
        : serializeDeliveryChargesForDb(existingRow.delivery_charges);

    const result = await pool.query(
      `UPDATE fields 
       SET name = $1, description = $2, coordinates = $3::jsonb, location = $4, image = $5, 
           farm_id = $6, field_size = $7, field_size_unit = $8, area_m2 = $9, 
           available_area = $10, total_area = $11, weather = $12, has_webcam = $13, webcam_url = $14, is_own_field = $15,
           category = $16, subcategory = $17, price = $18, price_per_m2 = $19, unit = $20, quantity = $21,
           farmer_name = $22, available = $23, rating = $24, reviews = $25,
           production_rate = $26, production_rate_unit = $27, harvest_dates = $28::jsonb,
           shipping_option = $29, delivery_charges = $30::jsonb, owner_id = $31,
           available_for_buy = $32, available_for_rent = $33, rent_price_per_month = $34,
           rent_duration_monthly = $35, rent_duration_quarterly = $36, rent_duration_yearly = $37,
           total_production = $39, distribution_price = $40, retail_price = $41,
           virtual_production_rate = $42, virtual_cost_per_unit = $43, app_fees = $44,
           potential_income = $45, user_virtual_rent = $46,
           estimated_delivery_date = $47, estimated_delivery_days = $48, total_production_unit = $49,
           quantity_sell_percent = $50,
           shipping_scope = $51, shipping_pickup = $52, shipping_delivery = $53, shipping_destinations = $54::jsonb
       WHERE id = $38 
       RETURNING *`,
      [
        name, description, coordinatesJson, location, image, farm_id, field_size, field_size_unit,
        area_m2, available_area, total_area, weather, has_webcam, webcam_url, is_own_field,
        category, subcategory, price, price_per_m2, unit, quantityForUpdate, farmer_name, available, rating, reviews,
        production_rate, production_rate_unit_final, harvestDatesJson, shipping_option, deliveryChargesJsonUpdate, owner_id,
        available_for_buy !== false && available_for_buy !== 'false',
        availRent,
        numericRentPrice,
        bool(rent_duration_monthly),
        bool(rent_duration_quarterly),
        bool(rent_duration_yearly),
        id,
        total_production ? parseFloat(total_production) : null,
        distribution_price ? parseFloat(distribution_price) : null,
        retail_price ? parseFloat(retail_price) : null,
        virtual_production_rate ? parseFloat(virtual_production_rate) : null,
        virtual_cost_per_unit ? parseFloat(virtual_cost_per_unit) : null,
        null,
        potential_income ? parseFloat(potential_income) : null,
        user_virtual_rent ? parseFloat(user_virtual_rent) : null,
        estimated_delivery_date_val,
        estimated_delivery_days_val,
        total_prod_unit_final,
        quantitySellPercentForUpdate,
        shipping_scope_val,
        shipping_pickup_val,
        shipping_delivery_val,
        JSON.stringify(shipping_destinations_val),
      ]
    );

    const updated = result.rows[0];
    if (
      Object.prototype.hasOwnProperty.call(req.body, 'short_description') ||
      Object.prototype.hasOwnProperty.call(req.body, 'shortDescription')
    ) {
      const v = Object.prototype.hasOwnProperty.call(req.body, 'short_description')
        ? req.body.short_description
        : req.body.shortDescription;
      await pool.query('UPDATE fields SET short_description = $1 WHERE id = $2', [v, id]);
      updated.short_description = v;
    }
    const gid = updated.id;
    const galleryUrls = req.body.gallery_image_urls ?? req.body.galleryImages;
    if (Array.isArray(galleryUrls) && gid) {
      const isAdmin = req.user && String(req.user.user_type || '').toLowerCase() === 'admin';
      if (req.user && (String(updated.owner_id) === String(req.user.id) || isAdmin)) {
        try {
          await replaceFieldGalleryImages(gid, galleryUrls);
        } catch (e) {
          console.error('Gallery update failed:', e);
        }
      }
    }
    await attachGalleryToFieldRows([updated]);
    res.json(updated);
  } catch (error) {
    console.error('Error updating field:', error);
    res.status(500).json({ error: 'Failed to update field' });
  }
});

// Delete a field
router.delete('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const deleteField = await pool.query("DELETE FROM fields WHERE id = $1 RETURNING *", [id]);
    if (deleteField.rows.length === 0) {
      return res.status(404).json({ msg: 'Field not found' });
    }
    res.json({ msg: 'Field deleted' });
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
});

module.exports = router;
