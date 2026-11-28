import { getUniwareConfig, getAccessToken, uniwarePost, safeText } from '../lib/uniware.js';

function fail(res, code, message, extra = {}, httpStatus = 400) {
  return res.status(httpStatus).json({ ok: false, code, message, ...extra });
}
function validDate(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(`${s}T00:00:00+05:30`));
}
function indiaDateToUtc(date, end = false) {
  return new Date(`${date}T${end ? '23:59:59' : '00:00:00'}+05:30`).toISOString();
}

// Small CSV parser that supports quoted commas, escaped quotes and CRLF.
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (ch !== '\r') field += ch;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  if (!rows.length) return [];
  const headers = rows.shift().map((h) => String(h || '').replace(/^\uFEFF/, '').trim());
  const skuIndex = headers.findIndex((h) => ['sku code', 'master sku'].includes(h.toLowerCase()));
  if (skuIndex < 0) throw Object.assign(new Error(`Product Master CSV must contain a SKU Code or Master SKU column. Found: ${headers.join(', ')}`), { code: 'PRODUCT_MASTER_SKU_COLUMN_MISSING' });
  const all = rows.map((r) => String(r[skuIndex] || '').trim()).filter(Boolean);
  const counts = new Map(); for (const sku of all) counts.set(sku, (counts.get(sku) || 0) + 1);
  const duplicates = [...counts].filter(([, count]) => count > 1).map(([sku]) => sku);
  if (duplicates.length) throw Object.assign(new Error(`Product Master contains duplicate SKU values (${duplicates.length}). Fix duplicate rows before inventory sync. Examples: ${duplicates.slice(0, 8).join(', ')}`), { code: 'PRODUCT_MASTER_DUPLICATE_SKU', duplicates: duplicates.slice(0, 50) });
  return [...counts.keys()];
}

async function getProductMasterSkus() {
  const csvUrl = process.env.PRODUCT_MASTER_CSV_URL || 'https://docs.google.com/spreadsheets/d/1RbuMEHPVJHpa58cThGGKHX9mjOt50VKU7BN9_3Kvy10/export?format=csv';
  let parsed;
  try { parsed = new URL(csvUrl); } catch { throw Object.assign(new Error('PRODUCT_MASTER_CSV_URL is not a valid URL.'), { code: 'PRODUCT_MASTER_URL_INVALID' }); }
  if (parsed.protocol !== 'https:') throw Object.assign(new Error('Product Master CSV URL must use HTTPS.'), { code: 'PRODUCT_MASTER_URL_INVALID' });
  const response = await fetch(parsed, { headers: { Accept: 'text/csv,text/plain;q=0.9,*/*;q=0.8' }, signal: AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined });
  if (!response.ok) throw Object.assign(new Error(`Could not read Product Master CSV (HTTP ${response.status}).`), { code: 'PRODUCT_MASTER_FETCH_FAILED', upstreamStatus: response.status });
  const csv = await response.text();
  const skus = parseCsv(csv);
  if (!skus.length) throw Object.assign(new Error('Product Master CSV contains no SKU Code values.'), { code: 'PRODUCT_MASTER_EMPTY' });
  return skus;
}

function mergeSnapshots(bySku, snapshots) {
  for (const row of snapshots || []) {
    const sku = String(row?.itemTypeSKU || '').trim();
    if (!sku) continue;
    const qty = Number(row?.inventory ?? 0);
    if (!Number.isFinite(qty)) continue;
    // API may return the same SKU more than once; sum rows as per the dashboard rule.
    bySku.set(sku, (bySku.get(sku) || 0) + qty);
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ ok: false, message: 'Use POST.' }); }

  try {
    const reportType = String(req.body?.reportType || 'inventory').toLowerCase();
    const config = await getUniwareConfig();
    const token = await getAccessToken(config);

    if (reportType === 'inventory') {
      // Uniware docs: itemTypeSKUs (up to 10,000 per call) OR updatedSinceInMinutes (max 1,440), or both.
      // Full baseline uses the Product Master SKU list in batches; an incremental-only response is not a full snapshot.
      const skus = await getProductMasterSkus();
      const bySku = new Map();
      const batchSize = 10000;
      let apiCalls = 0;
      for (let offset = 0; offset < skus.length; offset += batchSize) {
        const batch = skus.slice(offset, offset + batchSize);
        const result = await uniwarePost(config, token, '/services/rest/v1/inventory/inventorySnapshot/get', { itemTypeSKUs: batch });
        if (!Array.isArray(result.inventorySnapshots)) {
          throw Object.assign(new Error('Uniware response did not contain an inventorySnapshots list.'), { code: 'INVALID_INVENTORY_RESPONSE', diagnostic: { requestPath: '/services/rest/v1/inventory/inventorySnapshot/get', responseFields: Object.keys(result || {}) } });
        }
        mergeSnapshots(bySku, result.inventorySnapshots);
        apiCalls++;
      }
      // Include master SKUs that returned no snapshot as zero, without dropping them.
      for (const sku of skus) if (!bySku.has(sku)) bySku.set(sku, 0);
      const inventory = [...bySku.entries()].map(([skuCode, inventory]) => ({ skuCode, inventory }));
      const totalInventory = inventory.reduce((sum, row) => sum + row.inventory, 0);
      return res.status(200).json({
        ok: true,
        mode: 'direct-inventory-snapshot',
        report: 'Inventory Snapshot',
        message: 'Complete Product Master SKU inventory snapshot fetched from Uniware.',
        skuSource: 'Product Master CSV',
        requestedSkuCount: skus.length,
        recordCount: inventory.length,
        apiCalls,
        totalInventory,
        inventory
      });
    }

    if (reportType === 'sales') {
      const startDate = String(req.body?.startDate || '');
      const endDate = String(req.body?.endDate || '');
      if (!validDate(startDate) || !validDate(endDate) || startDate > endDate) return fail(res, 'INVALID_DATE_RANGE', 'Enter a valid date range in YYYY-MM-DD format.');
      const start = new Date(`${startDate}T00:00:00+05:30`);
      const end = new Date(`${endDate}T23:59:59+05:30`);
      const days = Math.floor((end - start) / 86400000) + 1;
      if (days > 92) return fail(res, 'DATE_RANGE_TOO_LARGE', 'Uniware allows a maximum date range of 3 months. Split the export into smaller ranges.');
      const payload = {
        exportJobTypeName: 'Sale Orders',
        // Uniware's live UI sends these internal column keys (not display labels).
        // The API field is intentionally spelled exportColums: Uniware rejects exportColumns.
        exportColums: ['invoiceCreated', 'skuCode', 'channel'],
        // Confirmed from Uniware's browser request payload. The filter ID is a string key,
        // and dateRange uses epoch milliseconds (India-local day boundaries).
        exportFilters: [{
          id: 'invoicedOn',
          dateRange: {
            start: new Date(`${startDate}T00:00:00+05:30`).getTime(),
            end: new Date(`${endDate}T23:59:59.999+05:30`).getTime()
          }
        }],
        frequency: 'ONETIME',
        reportName: `KUCHIPOO Sale Orders ${startDate} to ${endDate}`
      };
      const result = await uniwarePost(config, token, '/services/rest/v1/export/job/create', payload);
      if (result.successful !== true || !result.jobCode) {
        return fail(res, 'EXPORT_CREATE_REJECTED', safeText(result.message || 'Uniware did not confirm export job creation.', 500), {
          errors: Array.isArray(result.errors) ? result.errors.map(e => ({ code: e.code, fieldName: safeText(e.fieldName, 100), description: safeText(e.description, 300), message: safeText(e.message, 300) })) : []
        });
      }
      return res.status(200).json({ ok: true, message: 'Sale Orders export job created successfully.', exportJobId: result.exportJobId || null, jobCode: result.jobCode, report: payload.exportJobTypeName, columns: payload.exportColums, filter: 'invoicedOn', dateRange: { startDate, endDate } });
    }

    return fail(res, 'INVALID_REPORT_TYPE', 'reportType must be inventory or sales.');
  } catch (error) {
    const diagnostic = error.diagnostic || null;
    console.error('Uniware export create failed', JSON.stringify({
      code: error.code || 'ERROR',
      upstreamStatus: error.upstreamStatus || null,
      message: safeText(error.message, 900),
      diagnostic
    }));
    return fail(res, error.code || 'EXPORT_CREATE_FAILED', safeText(error.message || 'Could not create Uniware export.', 900), {
      upstreamStatus: error.upstreamStatus || null,
      diagnostic
    }, error.upstreamStatus ? 502 : 500);
  }
}
