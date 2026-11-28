import { getUniwareConfig, getAccessToken, uniwarePost, safeText } from '../lib/uniware.js';

function parseCsv(text) {
  const rows = []; let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c === '"' && text[i + 1] === '"') { field += '"'; i++; } else if (c === '"') quoted = false; else field += c; }
    else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  if (!rows.length) return [];
  const headers = rows.shift().map(h => String(h || '').replace(/^\uFEFF/, '').trim());
  const sku = headers.indexOf('Item SKU Code'), date = headers.indexOf('Invoice Created'), channel = headers.indexOf('Channel Name');
  if ([sku, date, channel].some(i => i < 0)) throw Object.assign(new Error(`Sale Orders CSV missing required columns. Found: ${headers.join(', ')}`), { code: 'SALES_CSV_COLUMNS_MISSING' });
  return rows.filter(r => r.some(v => String(v || '').trim())).map(r => ({ sku: String(r[sku] || '').trim(), invoiceCreated: String(r[date] || '').trim(), channel: String(r[channel] || '') })).filter(r => r.sku && r.invoiceCreated);
}
function summarizeSales(rows) {
  const sku = new Map(), channels = new Map(), daily = new Map(), monthly = new Map(), skuChannel = new Map();
  for (const r of rows) {
    const day = r.invoiceCreated.slice(0, 10); const month = /^\d{4}-\d{2}/.test(day) ? `${day.slice(0, 7)}-01` : 'Unknown';
    sku.set(r.sku, (sku.get(r.sku) || 0) + 1);
    channels.set(r.channel, (channels.get(r.channel) || 0) + 1);
    daily.set(day, (daily.get(day) || 0) + 1); monthly.set(month, (monthly.get(month) || 0) + 1);
    const key = `${r.sku}\u0000${day}\u0000${r.channel}`; skuChannel.set(key, (skuChannel.get(key) || 0) + 1);
  }
  return {
    totalInvoicedUnits: rows.length, uniqueSkus: sku.size, activeChannels: channels.size,
    channels: [...channels].map(([channel, units]) => ({ channel, units })).sort((a,b) => b.units-a.units),
    daily: [...daily].map(([date, units]) => ({ date, units })).sort((a,b) => a.date.localeCompare(b.date)),
    monthly: [...monthly].map(([month, units]) => ({ month, units })).sort((a,b) => a.month.localeCompare(b.month)),
    skuSales: [...sku].map(([skuCode, units]) => ({ skuCode, units })).sort((a,b) => b.units-a.units),
    skuDateChannel: [...skuChannel].map(([key, units]) => { const [skuCode, date, channel] = key.split('\u0000'); return { skuCode, date, channel, units }; })
  };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ ok: false, message: 'Use POST.' }); }
  const jobCode = String(req.body?.jobCode || '').trim();
  if (!jobCode || jobCode.length > 200) return res.status(400).json({ ok: false, code: 'JOB_CODE_REQUIRED', message: 'Enter the export job code.' });
  try {
    const config = await getUniwareConfig(); const token = await getAccessToken(config);
    const result = await uniwarePost(config, token, '/services/rest/v1/export/job/status', { jobCode });
    const status = safeText(result.status || 'UNKNOWN', 100).toUpperCase();
    const filePath = typeof result.filePath === 'string' ? result.filePath : null;
    let salesData = null, download = null;
    if (status === 'COMPLETE' && filePath) {
      let url; try { url = new URL(filePath); } catch { throw Object.assign(new Error('Uniware returned an invalid CSV download link.'), { code: 'CSV_URL_INVALID' }); }
      if (url.protocol !== 'https:') throw Object.assign(new Error('CSV download link must use HTTPS.'), { code: 'CSV_URL_INVALID' });
      const csvResponse = await fetch(url, { headers: { Accept: 'text/csv,*/*' }, signal: AbortSignal.timeout ? AbortSignal.timeout(120000) : undefined });
      if (!csvResponse.ok) throw Object.assign(new Error(`CSV download failed (HTTP ${csvResponse.status}).`), { code: 'CSV_DOWNLOAD_FAILED', upstreamStatus: csvResponse.status });
      const csv = await csvResponse.text();
      if (csv.length > 40 * 1024 * 1024) throw Object.assign(new Error('CSV exceeds the 40 MB processing limit.'), { code: 'CSV_TOO_LARGE' });
      const rows = parseCsv(csv); salesData = summarizeSales(rows);
      download = { downloaded: true, bytes: Buffer.byteLength(csv, 'utf8'), rows: rows.length };
    }
    return res.status(200).json({ ok: result.successful !== false, message: safeText(result.message || 'Export job status retrieved.', 500), status, filePath, download, salesData,
      errors: Array.isArray(result.errors) ? result.errors.map(e => ({ code: e.code, fieldName: safeText(e.fieldName, 100), description: safeText(e.description, 300), message: safeText(e.message, 300) })) : [] });
  } catch (error) {
    console.error('Uniware export status/download failed', JSON.stringify({ code: error.code || 'ERROR', upstreamStatus: error.upstreamStatus || null, message: safeText(error.message, 900), diagnostic: error.diagnostic || null }));
    return res.status(error.upstreamStatus ? 502 : 500).json({ ok: false, code: error.code || 'EXPORT_STATUS_FAILED', upstreamStatus: error.upstreamStatus || null, message: safeText(error.message || 'Could not read/process export status.', 900), diagnostic: error.diagnostic || null });
  }
}
