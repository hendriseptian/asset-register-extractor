import { buildExtractionPrompt, buildTableMappingPrompt, PSV_FIELDS, buildBvvExtractionPrompt, buildBvvTableMappingPrompt, BVV_FIELDS } from './prompts.js';
import { extractWithGemini, mapTableWithGemini } from './gemini.js';
import { buildPvDocumentPrompt } from './pv-prompts.js';
import { buildPvUtPrompt } from './pv-ut-prompts.js';


// Allow GitHub Pages user sites automatically (https://<username>.github.io).
// Keep local development origins explicit; do not reflect arbitrary Origin values.
const LOCAL_DEVELOPMENT_ORIGINS = new Set([
  'http://localhost:5500',
  'http://127.0.0.1:5500'
]);

const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
const MAX_TABLE_BYTES = 90 * 1024;
const MODEL_DEFAULT = 'gemini-3.5-flash-lite';

// Shared tag normalizer used by PV intake and PV UT extraction routes.
function normalizeTag(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Dedicated helper for the PV extraction endpoint to avoid route-local name shadowing.
function normalizePvTag(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function getAllowedOrigin(request) {
  const origin = request.headers.get('Origin');
  if (!origin) return null;

  if (LOCAL_DEVELOPMENT_ORIGINS.has(origin)) return origin;

  try {
    const parsed = new URL(origin);
    const isCanonicalHttpsOrigin =
      parsed.protocol === 'https:' &&
      parsed.origin === origin &&
      !parsed.username &&
      !parsed.password;

    // GitHub Pages account sites use exactly one account label before github.io.
    // Example: https://hendriseptian.github.io
    const isGitHubPagesOrigin =
      isCanonicalHttpsOrigin &&
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.github\.io$/i.test(parsed.hostname);

    return isGitHubPagesOrigin ? origin : null;
  } catch {
    return null;
  }
}

function cors(request) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };

  const allowedOrigin = getAllowedOrigin(request);
  if (allowedOrigin) headers['Access-Control-Allow-Origin'] = allowedOrigin;

  return headers;
}

function json(request, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors(request), 'Content-Type': 'application/json; charset=utf-8' }
  });
}


// MECHASSET Equipment API helpers. Mutating and read operations require a Worker secret.
const EQUIPMENT_MODULES = new Set(['PSV', 'BVV', 'PV']);
const EQUIPMENT_FIELDS = ['tag', 'serial_number', 'equipment_name', 'owner_operator', 'location'];
const MAX_EQUIPMENT_FIELD_LENGTH = 300;

async function tokenMatches(provided, expected) {
  if (!provided || !expected) return false;
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(provided)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected))
  ]);
  const left = new Uint8Array(a);
  const right = new Uint8Array(b);
  let difference = 0;
  for (let i = 0; i < left.length; i++) difference |= left[i] ^ right[i];
  return difference === 0;
}

async function equipmentApiAuthorized(request, env) {
  const expected = env.MECHASSET_API_TOKEN;
  const authorization = request.headers.get('Authorization') || '';
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return Boolean(expected && match && await tokenMatches(match[1].trim(), expected));
}

function validateEquipmentPayload(body, requireModule = false) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return 'Request body must be a JSON object.';
  }
  if (requireModule && !EQUIPMENT_MODULES.has(String(body.module || '').toUpperCase())) {
    return 'module must be PSV, BVV, or PV.';
  }
  for (const field of EQUIPMENT_FIELDS) {
    if (body[field] !== undefined && body[field] !== null &&
        (typeof body[field] !== 'string' || body[field].length > MAX_EQUIPMENT_FIELD_LENGTH)) {
      return field + ' must be text up to 300 characters.';
    }
  }
  if (body.identity_json !== undefined &&
      (!body.identity_json || typeof body.identity_json !== 'object' || Array.isArray(body.identity_json))) {
    return 'identity_json must be a JSON object.';
  }
  return null;
}

function parseMapping(value) {
  try {
    const parsed = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function filenameTagCandidate(fileName) {
  const name = String(fileName || '').split(/[\\/]/).pop().replace(/\.[^.]+$/, '').trim();
  // Only accept an explicit PSV/BV-style filename, never certificate or serial-number filenames.
  if (!/^(?:BV|PSV)[-_ ]/i.test(name) || (name.match(/\d/g) || []).length < 2) return null;
  return name.replace(/\s+/g, ' ').trim();
}
// Split combined BV/BVV "Model / Ukuran" strings into the workbook's separate fields.
// BVV_YEAR_SPLIT_FIX_2026_11_19: uses split('/') and digit validation; no year regex.
function normalizeBvvYearAndUsed(record) {
  const output = { ...record };
  // Example: "1994/1994" under "Tahun Dibuat / Digunakan".
  // Split without a regular expression to avoid escaping/build-parser issues.
  const value = String(output.year_built ?? '').trim();
  const parts = value.split('/');
  if (parts.length === 2) {
    const built = parts[0].trim();
    const used = parts[1].trim();
    const isFourDigitYear = (year) => year.length === 4 && year.split('').every((ch) => ch >= '0' && ch <= '9');
    if (isFourDigitYear(built) && isFourDigitYear(used)) {
      output.year_built = built;
      if (!String(output.used ?? '').trim()) output.used = used;
    }
  }
  return output;
}

function normalizeBvvModelAndSize(record) {
  const output = { ...record };
  const modelText = String(output.model ?? '').trim();
  if (!modelText) return output;

  // Example: 2010-51/8"#150 -> model=2010-51, size=8", rating=#150.
  // Require an inch marker to avoid splitting ordinary model numbers or fractions.
  const combined = modelText.match(/^(.+?)\s*\/\s*(\d+(?:\s*[- ]\s*\d+\s*\/\s*\d+)?\s*(?:["″”]|inch(?:es)?|in\b))\s*(#\s*\d+|class\s*\d+)?\s*$/i);
  if (!combined) return output;

  const parsedModel = combined[1].trim();
  const parsedSize = combined[2].trim().replace(/[″”]/g, '"').replace(/\s+/g, ' ');
  const parsedRating = combined[3] ? combined[3].replace(/\s+/g, '').replace(/^class/i, '#') : null;

  output.model = parsedModel;
  if (!String(output.bvv_size_inch ?? '').trim()) output.bvv_size_inch = parsedSize;
  if (!String(output.bvv_rating ?? '').trim() && parsedRating) output.bvv_rating = parsedRating;
  return output;
}

function normalizePsvInspectionDates(record) {
  const output = { ...record };
  const dateInW = String(output.date_inspection ?? '').trim();
  const dateInL = String(output.actual_inspection_date ?? '').trim();

  // W is canonical. If W is empty, retain an existing L value as the best available date.
  const canonicalDate = dateInW || dateInL;
  if (canonicalDate) {
    output.date_inspection = canonicalDate;
    output.actual_inspection_date = canonicalDate;
    const year = canonicalDate.match(/\b\d{4}\b/);
    if (year) output.actual_inspection = year[0];
  }
  return output;
}

function normalizeRecords(records, fileName = '') {
  if (!Array.isArray(records)) throw new Error('AI response does not contain a records array.');
  const candidateTag = records.length === 1 ? filenameTagCandidate(fileName) : null;
  return records.map((record) => {
    const output = {};
    for (const [key] of PSV_FIELDS) output[key] = record?.[key] ?? null;
    output._source_location = record?._source_location ?? null;
    if ((!output.tag_psv || !String(output.tag_psv).trim()) && candidateTag) {
      output.tag_psv = candidateTag;
      output._tag_source = 'filename_candidate';
      output._source_location = [output._source_location, `Tag PSV candidate recovered from filename: ${fileName} (verify against source document)`].filter(Boolean).join(' | ');
    }
    Object.assign(output, normalizePsvInspectionDates(output));
    const confidence = Number(record?._confidence);
    output._confidence = output._tag_source === 'filename_candidate'
      ? Math.min(0.55, Number.isFinite(confidence) ? Math.max(0, confidence) : 0.5)
      : (Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0.5);
    return output;
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(request) });

    if (url.pathname === '/api/health' && request.method === 'GET') {
      return json(request, {
        ok: true,
        service: 'asset-register-extractor-worker',
        aiProvider: env.GEMINI_API_KEY ? 'gemini-configured' : 'not-configured',
        model: env.GEMINI_MODEL || MODEL_DEFAULT,
        template: 'DTP PSV 39-column A:AM'
      });
    }

    // Read-only D1 connectivity check. Exposes only availability, never stored data.
    if (url.pathname === '/api/db/health' && request.method === 'GET') {
      if (!env.DB) {
        return json(request, { ok: false, database: 'unavailable', error: 'D1 binding DB is not configured.' }, 503);
      }
      try {
        const result = await env.DB.prepare(
          "SELECT COUNT(*) AS table_count FROM sqlite_master WHERE type = 'table' AND name IN (?, ?, ?, ?, ?)"
        ).bind('equipment', 'extraction_jobs', 'job_documents', 'processing_batches', 'extracted_records').first();

        const tableCount = Number(result?.table_count || 0);
        return json(request, {
          ok: tableCount === 5,
          database: tableCount === 5 ? 'connected' : 'connected_schema_incomplete',
          expected_tables: 5,
          available_tables: tableCount
        }, tableCount === 5 ? 200 : 503);
      } catch (error) {
        return json(request, {
          ok: false,
          database: 'query_failed',
          error: 'D1 health query failed.'
        }, 503);
      }
    }

    // Equipment CRUD API. No records are exposed unless the caller has the private API token.
    if (url.pathname === '/api/equipment' || url.pathname.startsWith('/api/equipment/')) {
      if (!env.DB) return json(request, { error: 'D1 binding DB is not configured.' }, 503);
      if (!env.MECHASSET_API_TOKEN) return json(request, { error: 'Equipment API authentication is not configured.' }, 503);
      if (!await equipmentApiAuthorized(request, env)) {
        return json(request, { error: 'Unauthorized.' }, 401);
      }

      try {
        if (url.pathname === '/api/equipment' && request.method === 'GET') {
          const module = String(url.searchParams.get('module') || '').toUpperCase();
          const search = String(url.searchParams.get('search') || '').trim().slice(0, 100);
          if (module && !EQUIPMENT_MODULES.has(module)) {
            return json(request, { error: 'module must be PSV, BVV, or PV.' }, 400);
          }
          let query = 'SELECT id, module, tag, serial_number, equipment_name, owner_operator, location, identity_json, created_at, updated_at FROM equipment';
          const conditions = [];
          const values = [];
          if (module) { conditions.push('module = ?'); values.push(module); }
          if (search) {
            conditions.push('(tag LIKE ? OR serial_number LIKE ? OR equipment_name LIKE ?)');
            const term = '%' + search + '%';
            values.push(term, term, term);
          }
          if (conditions.length) query += ' WHERE ' + conditions.join(' AND ');
          query += ' ORDER BY updated_at DESC LIMIT 500';
          const result = await env.DB.prepare(query).bind(...values).all();
          return json(request, { ok: true, equipment: result.results || [], count: (result.results || []).length });
        }

        if (url.pathname === '/api/equipment' && request.method === 'POST') {
          const body = await request.json();
          const validationError = validateEquipmentPayload(body, true);
          if (validationError) return json(request, { error: validationError }, 400);
          const module = String(body.module).toUpperCase();
          const id = crypto.randomUUID();
          const identity = JSON.stringify(body.identity_json || {});
          const values = EQUIPMENT_FIELDS.map((field) => body[field] == null ? null : body[field].trim());
          await env.DB.prepare(
            'INSERT INTO equipment (id, module, tag, serial_number, equipment_name, owner_operator, location, identity_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
          ).bind(id, module, ...values, identity).run();
          const created = await env.DB.prepare(
            'SELECT id, module, tag, serial_number, equipment_name, owner_operator, location, identity_json, created_at, updated_at FROM equipment WHERE id = ?'
          ).bind(id).first();
          return json(request, { ok: true, equipment: created }, 201);
        }

        const id = decodeURIComponent(url.pathname.slice('/api/equipment/'.length));
        if (!id || id.includes('/')) return json(request, { error: 'A valid equipment ID is required.' }, 400);

        if (request.method === 'GET') {
          const item = await env.DB.prepare(
            'SELECT id, module, tag, serial_number, equipment_name, owner_operator, location, identity_json, created_at, updated_at FROM equipment WHERE id = ?'
          ).bind(id).first();
          return item ? json(request, { ok: true, equipment: item }) : json(request, { error: 'Equipment not found.' }, 404);
        }

        if (request.method === 'PUT') {
          const body = await request.json();
          const validationError = validateEquipmentPayload(body, false);
          if (validationError) return json(request, { error: validationError }, 400);
          const existing = await env.DB.prepare('SELECT id FROM equipment WHERE id = ?').bind(id).first();
          if (!existing) return json(request, { error: 'Equipment not found.' }, 404);
          const assignments = [];
          const values = [];
          for (const field of EQUIPMENT_FIELDS) {
            if (Object.prototype.hasOwnProperty.call(body, field)) {
              assignments.push(field + ' = ?');
              values.push(body[field] == null ? null : body[field].trim());
            }
          }
          if (Object.prototype.hasOwnProperty.call(body, 'module')) {
            const module = String(body.module || '').toUpperCase();
            if (!EQUIPMENT_MODULES.has(module)) return json(request, { error: 'module must be PSV, BVV, or PV.' }, 400);
            assignments.push('module = ?');
            values.push(module);
          }
          if (Object.prototype.hasOwnProperty.call(body, 'identity_json')) {
            assignments.push('identity_json = ?');
            values.push(JSON.stringify(body.identity_json));
          }
          if (!assignments.length) return json(request, { error: 'No supported fields were provided.' }, 400);
          assignments.push("updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')");
          values.push(id);
          await env.DB.prepare('UPDATE equipment SET ' + assignments.join(', ') + ' WHERE id = ?').bind(...values).run();
          const updated = await env.DB.prepare(
            'SELECT id, module, tag, serial_number, equipment_name, owner_operator, location, identity_json, created_at, updated_at FROM equipment WHERE id = ?'
          ).bind(id).first();
          return json(request, { ok: true, equipment: updated });
        }

        if (request.method === 'DELETE') {
          const result = await env.DB.prepare('DELETE FROM equipment WHERE id = ?').bind(id).run();
          if (!result.meta?.changes) return json(request, { error: 'Equipment not found.' }, 404);
          return json(request, { ok: true, deleted_id: id });
        }

        return json(request, { error: 'Method not allowed.' }, 405);
      } catch (error) {
        if (error instanceof SyntaxError) return json(request, { error: 'Invalid JSON request body.' }, 400);
        return json(request, { error: 'Equipment API request failed.' }, 500);
      }
    }

    // PV document and extracted-record persistence. Source binaries are never stored here.
    if (url.pathname === '/api/pv/equipment' || url.pathname === '/api/pv/documents' || url.pathname === '/api/pv/intake' || url.pathname.startsWith('/api/pv/intake/') || url.pathname === '/api/pv/register' || url.pathname === '/api/pv/records' || url.pathname.startsWith('/api/pv/records/')) {
      if (!env.DB) return json(request, { error: 'D1 binding DB is not configured.' }, 503);
      try {
        if (url.pathname === '/api/pv/equipment' && request.method === 'GET') {
          const result = await env.DB.prepare("SELECT id, module, tag, serial_number, equipment_name, owner_operator, location, identity_json FROM equipment WHERE module = 'PV' ORDER BY updated_at DESC LIMIT 500").all();
          return json(request, { ok: true, equipment: result.results || [], count: (result.results || []).length });
        }
        if (url.pathname === '/api/pv/intake' && request.method === 'GET') {
          const status = String(url.searchParams.get('status') || 'pending_identification');
          if (!['pending_identification', 'matched', 'rejected'].includes(status)) return json(request, { error: 'Invalid intake status.' }, 400);
          const result = await env.DB.prepare(
            'SELECT id, document_type, file_name, mime_type, extraction_model, record_json, status, created_at, updated_at FROM pv_intake_staging WHERE status = ? ORDER BY created_at DESC LIMIT 500'
          ).bind(status).all();
          const records = (result.results || []).map(row => ({ ...row, record: (() => { try { return JSON.parse(row.record_json); } catch { return {}; } })() }));
          return json(request, { ok: true, records, count: records.length });
        }
        if (url.pathname.startsWith('/api/pv/intake/') && request.method === 'PUT') {
          const stagingId = decodeURIComponent(url.pathname.slice('/api/pv/intake/'.length));
          const body = await request.json();
          const record = body.record;
          const tag = String(body.equipment_tag || record?.equipment_tag || '').trim().slice(0, 300);
          if (!stagingId || !tag || !record || typeof record !== 'object' || Array.isArray(record) || JSON.stringify(record).length > 60000) {
            return json(request, { error: 'A source-verified equipment_tag and record object are required.' }, 400);
          }
          const staged = await env.DB.prepare("SELECT * FROM pv_intake_staging WHERE id = ? AND status = 'pending_identification'").bind(stagingId).first();
          if (!staged) return json(request, { error: 'Pending PV intake record not found.' }, 404);
          record.equipment_tag = tag;
          const recordType = ['previous_ut', 'last_ut'].includes(record._record_type) ? record._record_type : 'document';
          delete record._record_type;
          let equipment = await env.DB.prepare(
            "SELECT id, tag FROM equipment WHERE module = 'PV' AND lower(trim(tag)) = lower(trim(?)) LIMIT 1"
          ).bind(tag).first();
          let created = false;
          if (!equipment) {
            const equipmentId = crypto.randomUUID();
            const identity = Object.fromEntries(Object.entries(record).filter(([key, value]) => !key.startsWith('_') && value !== null && value !== ''));
            await env.DB.prepare(
              "INSERT INTO equipment (id, module, tag, serial_number, equipment_name, owner_operator, location, identity_json) VALUES (?, 'PV', ?, ?, ?, ?, ?, ?)"
            ).bind(equipmentId, tag, record.serial_number || null, record.equipment_name || null, record.owner_operator || null, record.location || null, JSON.stringify({ ...identity, _registration_status: 'draft', _registration_source: staged.file_name })).run();
            equipment = { id: equipmentId, tag };
            created = true;
          } else {
            const existing = await env.DB.prepare("SELECT serial_number, equipment_name, owner_operator, location, identity_json FROM equipment WHERE id = ?").bind(equipment.id).first();
            let oldIdentity = {};
            try { oldIdentity = JSON.parse(existing?.identity_json || '{}'); } catch { oldIdentity = {}; }
            const incoming = Object.fromEntries(Object.entries(record).filter(([key, value]) => !key.startsWith('_') && value !== null && value !== ''));
            const mergedIdentity = { ...incoming, ...oldIdentity, _registration_source: staged.file_name };
            await env.DB.prepare(
              "UPDATE equipment SET serial_number = CASE WHEN serial_number IS NULL OR trim(serial_number) = '' THEN ? ELSE serial_number END, equipment_name = CASE WHEN equipment_name IS NULL OR trim(equipment_name) = '' THEN ? ELSE equipment_name END, owner_operator = CASE WHEN owner_operator IS NULL OR trim(owner_operator) = '' THEN ? ELSE owner_operator END, location = CASE WHEN location IS NULL OR trim(location) = '' THEN ? ELSE location END, identity_json = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?"
            ).bind(record.serial_number || null, record.equipment_name || null, record.owner_operator || null, record.location || null, JSON.stringify(mergedIdentity), equipment.id).run();
          }
          const documentId = crypto.randomUUID();
          await env.DB.batch([
            env.DB.prepare(
              'INSERT INTO pv_documents (id, equipment_id, document_type, file_name, mime_type, extraction_model) VALUES (?, ?, ?, ?, ?, ?)'
            ).bind(documentId, equipment.id, staged.document_type, staged.file_name, staged.mime_type, staged.extraction_model),
            env.DB.prepare(
              "INSERT INTO pv_extracted_records (id, document_id, equipment_id, record_type, record_json) VALUES (?, ?, ?, ?, ?)"
            ).bind(crypto.randomUUID(), documentId, equipment.id, recordType, JSON.stringify(record)),
            env.DB.prepare("UPDATE pv_intake_staging SET status = 'matched', record_json = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").bind(JSON.stringify(record), stagingId)
          ]);
          return json(request, { ok: true, status: created ? 'draft_created' : 'matched_existing', equipment_id: equipment.id, equipment_tag: equipment.tag, document_id: documentId });
        }
        if (url.pathname === '/api/pv/intake' && request.method === 'POST') {
          const body = await request.json();
          const recordType = String(body.record_type || 'document');
          if (!['document', 'previous_ut', 'last_ut'].includes(recordType)) return json(request, { error: 'record_type must be document, previous_ut, or last_ut.' }, 400);
          const isUtRecord = recordType === 'previous_ut' || recordType === 'last_ut';
          const defaultDocumentType = recordType === 'previous_ut' ? 'Previous UT' : recordType === 'last_ut' ? 'Last UT' : 'Other Supporting Documents';
          const documentType = String(body.document_type || defaultDocumentType).slice(0, 100);
          const fileName = String(body.file_name || '').slice(0, 255);
          const mimeType = String(body.mime_type || '').slice(0, 100) || null;
          const modelName = String(body.extraction_model || '').slice(0, 100) || null;
          const records = body.records;
          if (!fileName || !Array.isArray(records) || records.length < 1 || records.length > 100) {
            return json(request, { error: 'file_name and records[] (1-100) are required.' }, 400);
          }
          const normalizeTag = (value) => String(value || '').normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g, '');
          const equipmentResult = await env.DB.prepare("SELECT id, tag FROM equipment WHERE module = 'PV'").all();
          const knownEquipment = equipmentResult.results || [];
          const outcomes = [];
          const documentIds = new Map();
          for (const record of records) {
            if (!record || typeof record !== 'object' || Array.isArray(record) || JSON.stringify(record).length > 60000) {
              return json(request, { error: 'Each extracted record must be a JSON object up to 60 KB.' }, 400);
            }
            const tag = String(record.equipment_tag || '').trim().slice(0, 300);
            if (!tag) {
              const stagingId = crypto.randomUUID();
              await env.DB.prepare(
                'INSERT INTO pv_intake_staging (id, document_type, file_name, mime_type, extraction_model, record_json) VALUES (?, ?, ?, ?, ?, ?)'
              ).bind(stagingId, documentType, fileName, mimeType, modelName, JSON.stringify({ ...record, _record_type: recordType })).run();
              outcomes.push({ status: 'pending_identification', staging_id: stagingId, equipment_tag: null });
              continue;
            }
            const normalizedTag = normalizeTag(tag);
            const matches = knownEquipment.filter(item => normalizeTag(item.tag) === normalizedTag);
            let equipment = matches.length === 1 ? matches[0] : null;
            // UT documents are historical records, never authority to register a new pressure vessel.
            // If tag matching is missing or ambiguous, hold the record for manual identification.
            if (!equipment && isUtRecord) {
              const stagingId = crypto.randomUUID();
              await env.DB.prepare(
                'INSERT INTO pv_intake_staging (id, document_type, file_name, mime_type, extraction_model, record_json) VALUES (?, ?, ?, ?, ?, ?)'
              ).bind(stagingId, documentType, fileName, mimeType, modelName, JSON.stringify({ ...record, _record_type: recordType, _matching_note: matches.length > 1 ? 'Multiple existing equipment tags match after normalization.' : 'UT record did not match an existing PV equipment tag; no new equipment was created.' })).run();
              outcomes.push({ status: 'pending_identification', staging_id: stagingId, equipment_tag: tag, matching_candidates: matches.length });
              continue;
            }
            let created = false;
            if (!equipment) {
              const equipmentId = crypto.randomUUID();
              const identity = Object.fromEntries(Object.entries(record).filter(([key, value]) => !key.startsWith('_') && value !== null && value !== ''));
              await env.DB.prepare(
                "INSERT INTO equipment (id, module, tag, serial_number, equipment_name, owner_operator, location, identity_json) VALUES (?, 'PV', ?, ?, ?, ?, ?, ?)"
              ).bind(equipmentId, tag, record.serial_number || null, record.equipment_name || null, record.owner_operator || null, record.location || null, JSON.stringify({ ...identity, _registration_status: 'draft', _registration_source: fileName })).run();
              equipment = { id: equipmentId, tag };
              knownEquipment.push(equipment);
              created = true;
            } else {
              const existing = await env.DB.prepare("SELECT serial_number, equipment_name, owner_operator, location, identity_json FROM equipment WHERE id = ?").bind(equipment.id).first();
              let oldIdentity = {};
              try { oldIdentity = JSON.parse(existing?.identity_json || '{}'); } catch { oldIdentity = {}; }
              const incoming = Object.fromEntries(Object.entries(record).filter(([key, value]) => !key.startsWith('_') && value !== null && value !== ''));
              const mergedIdentity = { ...incoming, ...oldIdentity, _registration_source: fileName };
              await env.DB.prepare(
                "UPDATE equipment SET serial_number = CASE WHEN serial_number IS NULL OR trim(serial_number) = '' THEN ? ELSE serial_number END, equipment_name = CASE WHEN equipment_name IS NULL OR trim(equipment_name) = '' THEN ? ELSE equipment_name END, owner_operator = CASE WHEN owner_operator IS NULL OR trim(owner_operator) = '' THEN ? ELSE owner_operator END, location = CASE WHEN location IS NULL OR trim(location) = '' THEN ? ELSE location END, identity_json = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?"
              ).bind(record.serial_number || null, record.equipment_name || null, record.owner_operator || null, record.location || null, JSON.stringify(mergedIdentity), equipment.id).run();
            }
            let documentId = documentIds.get(equipment.id);
            if (!documentId) {
              documentId = crypto.randomUUID();
              await env.DB.prepare(
                'INSERT INTO pv_documents (id, equipment_id, document_type, period, file_name, mime_type, extraction_model) VALUES (?, ?, ?, ?, ?, ?, ?)'
              ).bind(documentId, equipment.id, documentType, recordType === 'previous_ut' ? 'previous' : recordType === 'last_ut' ? 'last' : null, fileName, mimeType, modelName).run();
              documentIds.set(equipment.id, documentId);
            }
            await env.DB.prepare(
              "INSERT INTO pv_extracted_records (id, document_id, equipment_id, record_type, record_json) VALUES (?, ?, ?, ?, ?)"
            ).bind(crypto.randomUUID(), documentId, equipment.id, recordType, JSON.stringify(record)).run();
            outcomes.push({ status: created ? 'draft_created' : 'matched_existing', equipment_id: equipment.id, equipment_tag: equipment.tag, document_id: documentId });
          }
          return json(request, { ok: true, outcomes, saved: outcomes.filter(x => x.status !== 'pending_identification').length, pending_identification: outcomes.filter(x => x.status === 'pending_identification').length }, 201);
        }
        if (url.pathname === '/api/pv/documents' && request.method === 'POST') {
          const body = await request.json();
          const equipmentId = String(body.equipment_id || '').slice(0, 100);
          const documentType = String(body.document_type || '').slice(0, 100);
          const fileName = String(body.file_name || '').slice(0, 255);
          const recordType = String(body.record_type || 'document');
          const records = body.records;
          if (!equipmentId || !documentType || !fileName || !Array.isArray(records) || records.length > 1000) {
            return json(request, { error: 'equipment_id, document_type, file_name and records[] (max 1000) are required.' }, 400);
          }
          if (!['document', 'previous_ut', 'last_ut'].includes(recordType)) return json(request, { error: 'Invalid record_type.' }, 400);
          const equipment = await env.DB.prepare("SELECT id FROM equipment WHERE id = ? AND module = 'PV'").bind(equipmentId).first();
          if (!equipment) return json(request, { error: 'PV equipment not found.' }, 404);
          const docId = crypto.randomUUID();
          const statements = [env.DB.prepare(
            'INSERT INTO pv_documents (id, equipment_id, document_type, period, file_name, mime_type, extraction_model) VALUES (?, ?, ?, ?, ?, ?, ?)'
          ).bind(docId, equipmentId, documentType, body.period ? String(body.period).slice(0, 20) : null, fileName, body.mime_type ? String(body.mime_type).slice(0, 100) : null, body.extraction_model ? String(body.extraction_model).slice(0, 100) : null)];
          for (const record of records) {
            if (!record || typeof record !== 'object' || Array.isArray(record) || JSON.stringify(record).length > 60000) {
              return json(request, { error: 'Each record must be a JSON object up to 60 KB.' }, 400);
            }
            statements.push(env.DB.prepare(
              'INSERT INTO pv_extracted_records (id, document_id, equipment_id, record_type, record_json) VALUES (?, ?, ?, ?, ?)'
            ).bind(crypto.randomUUID(), docId, equipmentId, recordType, JSON.stringify(record)));
          }
          await env.DB.batch(statements);
          return json(request, { ok: true, document_id: docId, saved_records: records.length }, 201);
        }

        if (url.pathname === '/api/pv/equipment/link-records' && request.method === 'POST') {
          const body = await request.json();
          const sourceId = String(body.source_equipment_id || '').trim();
          const targetTag = String(body.target_tag || '').trim().slice(0, 300);
          if (!sourceId || !targetTag) return json(request, { error: 'source_equipment_id and target_tag are required.' }, 400);
          if (sourceId.length > 100) return json(request, { error: 'Invalid source equipment id.' }, 400);
          const [source, target] = await Promise.all([
            env.DB.prepare("SELECT id, tag, identity_json FROM equipment WHERE id = ? AND module = 'PV'").bind(sourceId).first(),
            env.DB.prepare("SELECT id, tag, serial_number, equipment_name, owner_operator, location, identity_json FROM equipment WHERE module = 'PV' AND lower(trim(tag)) = lower(trim(?)) LIMIT 1").bind(targetTag).first()
          ]);
          if (!source) return json(request, { error: 'Source PV equipment group not found.' }, 404);
          if (!target) return json(request, { error: 'Target PV equipment tag not found.' }, 404);
          if (source.id === target.id) return json(request, { error: 'Source and target equipment are the same.' }, 400);
          const sourceCounts = await Promise.all([
            env.DB.prepare('SELECT COUNT(*) AS n FROM pv_extracted_records WHERE equipment_id = ?').bind(sourceId).first(),
            env.DB.prepare('SELECT COUNT(*) AS n FROM pv_documents WHERE equipment_id = ?').bind(sourceId).first()
          ]);
          const movedRecords = Number(sourceCounts[0]?.n || 0);
          const movedDocuments = Number(sourceCounts[1]?.n || 0);
          if (!movedRecords) return json(request, { error: 'No extracted records exist in the source group.' }, 409);
          let sourceIdentity = {};
          let targetIdentity = {};
          try { sourceIdentity = JSON.parse(source.identity_json || '{}'); } catch {}
          try { targetIdentity = JSON.parse(target.identity_json || '{}'); } catch {}
          const mergedIdentity = { ...sourceIdentity, ...targetIdentity };
          await env.DB.batch([
            env.DB.prepare('UPDATE pv_extracted_records SET equipment_id = ?, updated_at = strftime(\'%Y-%m-%dT%H:%M:%fZ\', \'now\') WHERE equipment_id = ?').bind(target.id, sourceId),
            env.DB.prepare('UPDATE pv_documents SET equipment_id = ? WHERE equipment_id = ?').bind(target.id, sourceId),
            env.DB.prepare("UPDATE equipment SET identity_json = ?, serial_number = COALESCE(NULLIF(serial_number, ''), ?), equipment_name = COALESCE(NULLIF(equipment_name, ''), ?), owner_operator = COALESCE(NULLIF(owner_operator, ''), ?), location = COALESCE(NULLIF(location, ''), ?), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").bind(JSON.stringify(mergedIdentity), sourceIdentity.serial_number || null, sourceIdentity.equipment_name || null, sourceIdentity.owner_operator || null, sourceIdentity.location || null, target.id),
            env.DB.prepare('DELETE FROM equipment WHERE id = ? AND module = \'PV\'').bind(sourceId)
          ]);
          return json(request, { ok: true, target_tag: target.tag, moved_records: movedRecords, moved_documents: movedDocuments });
        }

        if (url.pathname === '/api/pv/register' && request.method === 'GET') {
          const equipmentId = String(url.searchParams.get('equipment_id') || '').slice(0, 100);
          if (!equipmentId) return json(request, { error: 'equipment_id is required.' }, 400);
          const equipment = await env.DB.prepare("SELECT id, tag, serial_number, equipment_name, owner_operator, location, identity_json FROM equipment WHERE id = ? AND module = 'PV'").bind(equipmentId).first();
          if (!equipment) return json(request, { error: 'PV equipment not found.' }, 404);
          const result = await env.DB.prepare(
            'SELECT d.id AS document_id, d.document_type, d.period, d.file_name, d.extraction_model, d.created_at AS document_created_at, r.id AS record_id, r.equipment_id, r.record_type, r.record_json, r.review_status, r.created_at, r.updated_at FROM pv_documents d JOIN pv_extracted_records r ON r.document_id = d.id WHERE d.equipment_id = ? ORDER BY d.created_at DESC, r.created_at ASC LIMIT 5000'
          ).bind(equipmentId).all();
          const records = (result.results || []).map(row => ({ ...row, record: (() => { try { return JSON.parse(row.record_json); } catch { return {}; } })() }));
          return json(request, { ok: true, equipment, records, count: records.length });
        }

        if (url.pathname === '/api/pv/records' && request.method === 'DELETE') {
          const counts = await Promise.all([
            env.DB.prepare('SELECT COUNT(*) AS n FROM pv_extracted_records').first(),
            env.DB.prepare('SELECT COUNT(*) AS n FROM pv_documents').first(),
            env.DB.prepare("SELECT COUNT(*) AS n FROM equipment WHERE module = 'PV'").first(),
            env.DB.prepare('SELECT COUNT(*) AS n FROM pv_intake_staging').first()
          ]);
          const totals = counts.map(x => Number(x?.n || 0));
          await env.DB.batch([
            env.DB.prepare('DELETE FROM pv_extracted_records'),
            env.DB.prepare('DELETE FROM pv_documents'),
            env.DB.prepare('DELETE FROM pv_intake_staging'),
            env.DB.prepare("DELETE FROM equipment WHERE module = 'PV'")
          ]);
          return json(request, { ok: true, deleted_records: totals[0], deleted_documents: totals[1], deleted_equipment: totals[2], deleted_pending: totals[3] });
        }

        if (url.pathname.startsWith('/api/pv/records/') && request.method === 'DELETE') {
          const recordId = decodeURIComponent(url.pathname.slice('/api/pv/records/'.length));
          if (!recordId) return json(request, { error: 'record_id is required.' }, 400);
          const existing = await env.DB.prepare('SELECT document_id FROM pv_extracted_records WHERE id = ?').bind(recordId).first();
          if (!existing) return json(request, { error: 'PV extracted record not found.' }, 404);
          await env.DB.prepare('DELETE FROM pv_extracted_records WHERE id = ?').bind(recordId).run();
          await env.DB.prepare('DELETE FROM pv_documents WHERE id = ? AND NOT EXISTS (SELECT 1 FROM pv_extracted_records WHERE document_id = ?)').bind(existing.document_id, existing.document_id).run();
          return json(request, { ok: true, deleted_record_id: recordId });
        }

        if (url.pathname.startsWith('/api/pv/records/') && request.method === 'PUT') {
          const recordId = decodeURIComponent(url.pathname.slice('/api/pv/records/'.length));
          const body = await request.json();
          if (!recordId || !body.record || typeof body.record !== 'object' || Array.isArray(body.record)) return json(request, { error: 'record_id and record object are required.' }, 400);
          const status = String(body.review_status || 'pending');
          if (!['pending', 'reviewed', 'flagged'].includes(status)) return json(request, { error: 'review_status must be pending, reviewed, or flagged.' }, 400);
          if (JSON.stringify(body.record).length > 60000) return json(request, { error: 'Record exceeds 60 KB.' }, 413);
          const result = await env.DB.prepare("UPDATE pv_extracted_records SET record_json = ?, review_status = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?")
            .bind(JSON.stringify(body.record), status, recordId).run();
          if (!result.meta?.changes) return json(request, { error: 'PV extracted record not found.' }, 404);
          return json(request, { ok: true, record_id: recordId, review_status: status });
        }
        return json(request, { error: 'Method not allowed.' }, 405);
      } catch (error) {
        if (error instanceof SyntaxError) return json(request, { error: 'Invalid JSON request body.' }, 400);
        return json(request, { error: 'PV persistence request failed.' }, 500);
      }
    }

    if (!['/api/extract/document', '/api/extract/table', '/api/extract/bvv-document', '/api/extract/bvv-table', '/api/extract/pv-document', '/api/extract/pv-previous-ut', '/api/extract/pv-last-ut'].includes(url.pathname)) {
      return json(request, { error: 'Not found' }, 404);
    }
    if (request.method !== 'POST') return json(request, { error: 'Method not allowed' }, 405);
    if (!env.GEMINI_API_KEY) return json(request, { error: 'Gemini API key is not configured' }, 503);

    const model = env.GEMINI_MODEL || MODEL_DEFAULT;
    try {
      if (url.pathname === '/api/extract/document' || url.pathname === '/api/extract/bvv-document' || url.pathname === '/api/extract/pv-document' || url.pathname === '/api/extract/pv-previous-ut' || url.pathname === '/api/extract/pv-last-ut') {
        const form = await request.formData();
        const file = form.get('file');
        if (!file || typeof file.arrayBuffer !== 'function') {
          return json(request, { error: 'Upload a PDF or image in form field "file".' }, 400);
        }
        if (file.size > MAX_DOCUMENT_BYTES) return json(request, { error: 'File exceeds the 10 MB limit.' }, 413);
        const mimeType = file.type || 'application/octet-stream';
        if (!['application/pdf', 'image/png', 'image/jpeg', 'image/webp'].includes(mimeType)) {
          return json(request, { error: 'Supported document formats: PDF, PNG, JPEG and WEBP.' }, 415);
        }
        const bytes = new Uint8Array(await file.arrayBuffer());
        let binary = '';
        for (let offset = 0; offset < bytes.length; offset += 0x8000) {
          binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
        }
        const result = await extractWithGemini({
          apiKey: env.GEMINI_API_KEY,
          model,
          mimeType,
          base64: btoa(binary),
          prompt: url.pathname === '/api/extract/bvv-document'
            ? buildBvvExtractionPrompt(parseMapping(form.get('mapping')), file.name)
            : (url.pathname === '/api/extract/pv-previous-ut' || url.pathname === '/api/extract/pv-last-ut')
              ? buildPvUtPrompt(url.pathname === '/api/extract/pv-previous-ut' ? 'previous' : 'last', {
                  id: String(form.get('equipment_id') || '').slice(0, 100),
                  tag: String(form.get('equipment_tag') || '').slice(0, 200),
                  name: String(form.get('equipment_name') || '').slice(0, 200),
                  known_tags: (() => { try { const list = JSON.parse(form.get('known_equipment_tags') || '[]'); return Array.isArray(list) ? list.filter(x => x && typeof x.tag === 'string').slice(0, 500) : []; } catch { return []; } })()
                }, file.name)
              : url.pathname === '/api/extract/pv-document'
              ? buildPvDocumentPrompt(form.get('document_type'), {
                  id: String(form.get('equipment_id') || '').slice(0, 100),
                  tag: String(form.get('equipment_tag') || '').slice(0, 200),
                  name: String(form.get('equipment_name') || '').slice(0, 200)
                }, file.name)
              : buildExtractionPrompt(parseMapping(form.get('mapping')), file.name)
        });
        if (url.pathname === '/api/extract/pv-previous-ut' || url.pathname === '/api/extract/pv-last-ut') {
          const keys = ['equipment_tag','serial_number','report_date','inspection_date','component','measurement_location','measurement_point','thickness_reading','thickness_unit','corrosion_rate','remaining_life','remarks'];
          const records = (Array.isArray(result.records) ? result.records : []).map((record) => {
            const output = {};
            for (const key of keys) output[key] = record?.[key] ?? null;
            // Previous UT reports use the report date as the inspection date in this workflow.
            // Move that value to inspection_date so it is not shown as a separate report date.
            if (url.pathname.endsWith('previous-ut')) {
              output.inspection_date = output.inspection_date || output.report_date || null;
              output.report_date = null;
            }
            // Reject the common extraction error where Item/Tag No. is copied into Serial No.
            if (output.equipment_tag && output.serial_number && normalizePvTag(output.equipment_tag) === normalizePvTag(output.serial_number)) {
              output.serial_number = null;
            }
            output._source_location = record?._source_location ?? null;
            const confidence = Number(record?._confidence);
            output._confidence = Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0.5;
            return output;
          });
          return json(request, { ok: true, period: url.pathname.endsWith('previous-ut') ? 'previous' : 'last', records, provider: 'gemini', model: result._model_used || model });
        }
        if (url.pathname === '/api/extract/pv-document') {
          const records = (Array.isArray(result.records) ? result.records : []).map((record) => {
            const output = {};
            for (const key of ['equipment_tag','equipment_name','equipment_type','manufacturer','model','serial_number','year_built','date_built','year_used','owner_operator','location','design_code','design_pressure','design_temperature','mawp','operating_pressure','operating_temperature','volume','diameter','length_or_height','joint_efficiency','radiography','material_type','material_detail','material_shell','material_head','corrosion_allowance','nominal_thickness','inspection_date','inspection_summary','document_reference','fluid_service']) {
              output[key] = record?.[key] ?? null;
            }
            output._source_location = record?._source_location ?? null;
            const confidence = Number(record?._confidence);
            output._confidence = Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0.5;
            return output;
          });
          return json(request, { ok: true, records, provider: 'gemini', model: result._model_used || model });
        }
        if (url.pathname === '/api/extract/bvv-document') {
          const records = result.records.map((record) => {
            const output = {};
            for (const [key] of BVV_FIELDS) output[key] = record?.[key] ?? null;
            output._source_location = record?._source_location ?? null;
            output._confidence = Number.isFinite(Number(record?._confidence)) ? Math.max(0, Math.min(1, Number(record._confidence))) : 0.5;
            return normalizeBvvModelAndSize(normalizeBvvYearAndUsed(output));
          });
          return json(request, { ok: true, records, provider: 'gemini', model: result._model_used || model });
        }
        return json(request, { ok: true, records: normalizeRecords(result.records, file.name), provider: 'gemini', model: result._model_used || model });
      }

      const body = await request.json();
      if (!Array.isArray(body.headers) || !Array.isArray(body.rows)) {
        return json(request, { error: 'Request must contain headers[] and rows[].' }, 400);
      }
      if (body.headers.length > 100 || body.rows.length > 20 || JSON.stringify(body).length > MAX_TABLE_BYTES) {
        return json(request, { error: 'Table batch exceeds limits (100 columns, 20 rows, 90 KB).'}, 413);
      }
      if (!body.rows.length) return json(request, { ok: true, records: [], provider: 'gemini', model });

      const isBvvTable = url.pathname === '/api/extract/bvv-table';
      const result = await mapTableWithGemini({
        apiKey: env.GEMINI_API_KEY,
        model,
        prompt: (isBvvTable ? buildBvvTableMappingPrompt : buildTableMappingPrompt)({
          fileName: String(body.file_name || 'client.xlsx').slice(0, 200),
          sheetName: String(body.sheet_name || 'Sheet1').slice(0, 100),
          headers: body.headers,
          rows: body.rows,
          mapping: parseMapping(JSON.stringify(body.mapping || {}))
        })
      });
      if (isBvvTable) {
        const records = result.records.map((record) => {
          const output = {};
          for (const [key] of BVV_FIELDS) output[key] = record?.[key] ?? null;
          output._source_location = record?._source_location ?? null;
          output._confidence = Number.isFinite(Number(record?._confidence)) ? Math.max(0, Math.min(1, Number(record._confidence))) : 0.5;
          return normalizeBvvModelAndSize(output);
        });
        return json(request, { ok: true, records, provider: 'gemini', model: result._model_used || model });
      }
      return json(request, { ok: true, records: normalizeRecords(result.records), provider: 'gemini', model: result._model_used || model });
    } catch (error) {
      return json(request, { error: error?.message || 'Extraction failed.' }, 502);
    }
  }
};
