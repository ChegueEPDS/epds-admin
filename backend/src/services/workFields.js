const { randomUUID } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { databaseEngine, query, withTransaction } = require('../postgres');
const Tenant = require('../models/tenant');
const storage = require('./fileStorageService');
const { workReporting } = require('./workDashboard');
const { lockWorkRates } = require('./workExchangeRates');
const { workBillingDates } = require('./workBillingDates');
const { DEFAULT_WORK_TURNOVER_DAY, workTurnoverError } = require('./workTurnover');
const { isServiceTypeCode, updatePostgresWorkNumbers, updateMongoWorkNumbers } = require('./workNumbers');
const { withJobLease } = require('./scheduledJobLeaseService');

const cards = { basic: 0, offer: 1, execution: 2, completion: 3, invoice: 4, reporting: 0, documents: 0 };
const builtInFields = {
  basic: ['name', 'client', 'entityId', 'serviceTypeId', 'responsible', 'status', 'projectSize', 'description'],
  offer: ['totalAmount', 'currency', 'offerDate', 'contractDate', 'poNumber', 'deadline', 'paymentDays'],
  execution: ['cost', 'subcontractor', 'contract', 'margin'],
  completion: ['completionDate', 'paymentDeadline', 'certificate'],
  invoice: ['invoiceNumber', 'invoiceDate', 'paidAt', 'paymentDeadline'],
  reporting: ['backup', 'nextAction', 'actionDue', 'paymentStatus', 'invoiced', 'paid'],
  documents: []
};
const requiredBuiltInFields = new Set(['name', 'status', 'currency']);
const tableColumns = ['workNumber', 'name', 'entityId', 'serviceTypeId', 'responsible', 'status', 'deadline', 'totalAmount', 'subWorkCount'];
const ranks = { inquiry: 0, offer: 1, to_start: 2, in_progress: 2, on_hold: 2,
  completed_billable: 3, invoiced: 4, paid: 5, closed: 6, cancelled: 6, lost: 1 };
const types = ['text', 'longText', 'integer', 'decimal', 'date', 'amount', 'list', 'boolean', 'file'];
const uid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const empty = { version: 0, fields: [], entities: [], serviceTypes: [], projectSizeGrouping: false, addServiceTypeCodeToWorkNumber: false };
const workCatalogs = [
  { key: 'entities', reference: 'entityId', label: 'Entity' },
  { key: 'serviceTypes', reference: 'serviceTypeId', label: 'Service type' }
];
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const storageKey = (tenantId, id) => `work-fields/${tenantId}/${id}`;
const relevant = (field, status) => Object.hasOwn(cards, field.card) && Object.hasOwn(ranks, status) && ranks[status] >= cards[field.card];
const missing = (value) => value == null || value === '' || (Array.isArray(value) && !value.length);
const text = (value, max) => typeof value === 'string' && value.trim().length <= max ? value.trim() : null;

function normalizeSettings(stored) {
  const config = { ...empty, ...stored };
  const legacyFields = config.fields.filter((field) => field.card === 'description');
  const { description: descriptionOrder, ...fieldOrder } = config.fieldOrder || {};
  if (!legacyFields.length && !descriptionOrder) return config;

  const basicIds = [...builtInFields.basic.filter((id) => id !== 'description'),
    ...config.fields.filter((field) => field.card === 'basic').map((field) => field.id)];
  const descriptionIds = ['description', ...legacyFields.map((field) => field.id)];
  const orderWithin = (ids, order = []) => [
    ...order.filter((id) => ids.includes(id)), ...ids.filter((id) => !order.includes(id))
  ];
  return {
    ...config,
    fields: config.fields.map((field) => field.card === 'description' ? { ...field, card: 'basic' } : field),
    fieldOrder: { ...fieldOrder, basic: [
      ...orderWithin(basicIds, fieldOrder.basic), ...orderWithin(descriptionIds, descriptionOrder)
    ] }
  };
}

async function settings(tenantId) {
  if (databaseEngine() === 'postgresql') {
    const { rows } = await query('SELECT work_field_settings FROM tenants WHERE id=$1', [tenantId]);
    return normalizeSettings(rows[0]?.work_field_settings);
  }
  const tenant = await Tenant.findById(tenantId).select('workFieldSettings').lean();
  return normalizeSettings(tenant?.workFieldSettings);
}

function updateCatalog(current, input) {
  const catalog = workCatalogs.find((entry) => entry.key === input.catalog);
  if (!catalog || !object(input.entry)) throw fail('Enter a catalog and name.');
  const options = current[catalog.key] || [];
  const draft = input.entry;
  const previous = options.find((item) => item.id === draft.id);
  if (draft.id && !previous) throw fail('Catalog entry not found.', 404);
  if (!previous && options.length >= 200) throw fail('A catalog can have up to 200 entries.');
  const label = text(draft.label, 100);
  if (!label) throw fail('Enter a name of up to 100 characters.');
  const archived = draft.archived === true;
  if (!archived && options.some((item) => item.id !== previous?.id && !item.archived &&
      item.label.toLowerCase() === label.toLowerCase())) throw fail('An active entry with this name already exists.');
  const entry = { id: previous?.id || randomUUID(), label, archived };
  if (catalog.key === 'serviceTypes') {
    const value = Object.hasOwn(draft, 'code') ? draft.code : previous?.code ?? '';
    if (typeof value !== 'string') throw fail('Enter a service type code with 2 to 4 letters.');
    const original = value.trim().normalize('NFC');
    const code = original.toUpperCase().normalize('NFC');
    if (code && (!isServiceTypeCode(original) || !isServiceTypeCode(code))) {
      throw fail('Enter a service type code with 2 to 4 letters.');
    }
    if (code) entry.code = code;
  }
  return { ...current, version: current.version + 1, [catalog.key]: previous
    ? options.map((item) => item.id === entry.id ? entry : item)
    : [...options, entry] };
}

function buildSettings(current, input) {
  if (!object(input) || input.version !== current.version) throw fail('Settings changed. Reload and try again.', 409);
  if (Object.hasOwn(input, 'layout')) {
    const { fields, orders, hidden, columns } = input.layout || {};
    if (!Array.isArray(fields) || fields.length > 50 || !object(orders) || !Array.isArray(hidden) || !object(columns)) {
      throw fail('Invalid work layout.');
    }
    let next = current;
    const ids = new Map();
    for (const change of fields) {
      if (!object(change) || typeof change.key !== 'string' || !object(change.field) || ids.has(change.key) ||
          (change.field.id ? change.field.id !== change.key : !/^new:[\da-f-]+$/.test(change.key))) {
        throw fail('Invalid field change.');
      }
      next = buildSettings(next, { version: next.version, field: change.field });
      ids.set(change.key, change.field.id || next.fields.at(-1).id);
    }
    const resolve = (id) => ids.get(id) || id;
    for (const [card, order] of Object.entries(orders)) {
      if (!Array.isArray(order)) throw fail('Invalid field order.');
      next = buildSettings(next, { version: next.version, fieldOrder: { card, order: order.map(resolve) } });
    }
    const resolvedHidden = hidden.map(resolve);
    const available = new Set([...Object.values(builtInFields).flat(),
      ...next.fields.filter((field) => !field.archived && !field.required).map(({ id }) => id)]);
    if (resolvedHidden.length > available.size || new Set(resolvedHidden).size !== resolvedHidden.length ||
        resolvedHidden.some((id) => !available.has(id) || requiredBuiltInFields.has(id))) {
      throw fail('Only optional fields can be hidden.');
    }
    const validColumns = new Set([...tableColumns, ...next.fields.filter((field) => !field.archived).map(({ id }) => id)]);
    const visibility = Object.entries(columns).map(([id, value]) => [resolve(id), value]);
    if (visibility.some(([id, value]) => !validColumns.has(id) || typeof value !== 'boolean')) throw fail('Invalid table columns.');
    return { ...next, version: current.version + 1, hiddenFields: resolvedHidden, columnVisibility: Object.fromEntries(visibility) };
  }
  if (typeof input.projectSizeGrouping === 'boolean') {
    return { ...current, version: current.version + 1, projectSizeGrouping: input.projectSizeGrouping };
  }
  if (typeof input.addServiceTypeCodeToWorkNumber === 'boolean') {
    return { ...current, version: current.version + 1, addServiceTypeCodeToWorkNumber: input.addServiceTypeCodeToWorkNumber };
  }
  if (Object.hasOwn(input, 'catalog')) return updateCatalog(current, input);
  if (Object.hasOwn(input, 'fieldOrder')) {
    const { card, order, hidden } = input.fieldOrder || {};
    if (typeof card !== 'string' || !Object.hasOwn(cards, card) || !Array.isArray(order)) throw fail('Invalid field order.');
    const custom = current.fields.filter((field) => field.card === card && !field.archived);
    const available = new Set([...builtInFields[card], ...custom.map((field) => field.id)]);
    if (order.length > available.size || new Set(order).size !== order.length || order.some((id) => !available.has(id))) {
      throw fail('Invalid field order.');
    }
    const next = { ...current, version: current.version + 1, fieldOrder: { ...current.fieldOrder, [card]: order } };
    if (hidden !== undefined) {
      const required = new Set([...requiredBuiltInFields, ...custom.filter((field) => field.required).map((field) => field.id)]);
      if (!Array.isArray(hidden) || hidden.length > available.size || new Set(hidden).size !== hidden.length ||
          hidden.some((id) => !available.has(id) || required.has(id))) {
        throw fail('Only optional fields on this card can be hidden.');
      }
      next.hiddenFields = [...(current.hiddenFields || []).filter((id) => !available.has(id)), ...hidden];
    }
    return next;
  }
  if (!object(input.field)) throw fail('Field details are required.');
  const draft = input.field;
  const previous = current.fields.find((field) => field.id === draft.id);
  if (draft.id && !previous) throw fail('Field not found.', 404);
  if (!previous && current.fields.length >= 50) throw fail('A tenant can have up to 50 custom fields.');
  const label = text(draft.label, 100);
  if (!label || !types.includes(draft.type) || typeof draft.card !== 'string' || !Object.hasOwn(cards, draft.card)) {
    throw fail('Enter a field name, type and card.');
  }
  const multiple = draft.type === 'list' && draft.multiple === true;
  if (previous && (previous.type !== draft.type || previous.multiple !== multiple)) {
    throw fail('The field type and selection mode are fixed after creation.');
  }
  if (current.fields.some((field) => field.id !== previous?.id && !field.archived && draft.archived !== true &&
      field.label.toLowerCase() === label.toLowerCase())) throw fail('A field with this name already exists.');
  const options = [];
  if (draft.type === 'list') {
    if (!Array.isArray(draft.options) || draft.options.length > 100) throw fail('A list can have up to 100 options.');
    const seen = new Set();
    for (const option of draft.options) {
      const name = text(option?.label, 100);
      if (!name) throw fail('Each list option needs a name.');
      const existing = previous?.options.find((item) => item.id === option.id);
      if (option.id && !existing) throw fail('Unknown list option.');
      const id = existing?.id || randomUUID();
      if (seen.has(id)) throw fail('A list option appears more than once.');
      seen.add(id);
      options.push({ id, label: name, archived: option.archived === true });
    }
    for (const option of previous?.options || []) {
      if (!seen.has(option.id)) options.push({ ...option, archived: true });
    }
    const active = options.filter((option) => !option.archived);
    if (options.length > 100 || (!active.length && draft.archived !== true)) throw fail('Keep at least one active option and up to 100 total.');
    if (new Set(active.map((option) => option.label.toLowerCase())).size !== active.length) throw fail('List option names must be unique.');
  }
  const field = { id: previous?.id || randomUUID(), label, type: draft.type, card: draft.card, multiple, options,
    required: draft.required === true, showInList: draft.showInList === true, archived: draft.archived === true };
  if (field.type === 'file' && !field.archived &&
      current.fields.filter((item) => item.id !== field.id && item.type === 'file' && !item.archived).length >= 8) {
    throw fail('A tenant can have up to 8 active file fields.');
  }
  const next = { ...current, version: current.version + 1, fields: previous
    ? current.fields.map((item) => item.id === field.id ? field : item)
    : [...current.fields, field] };
  if (field.required && current.hiddenFields?.includes(field.id)) {
    next.hiddenFields = current.hiddenFields.filter((id) => id !== field.id);
  }
  return next;
}

function catalogSelections(config, work, input) {
  return Object.fromEntries(workCatalogs.map(({ key, reference, label }) => {
    const previous = work[reference] || null;
    if (!Object.hasOwn(input, reference)) return [reference, previous];
    const selected = input[reference];
    if (selected === null || selected === '') return [reference, null];
    if (!(config[key] || []).some((entry) => entry.id === selected && (!entry.archived || entry.id === previous))) {
      throw fail(`${label}: select an available option for this tenant.`);
    }
    return [reference, selected];
  }));
}

function workNumberPrefix(config, serviceTypeId) {
  if (config?.addServiceTypeCodeToWorkNumber !== true) return '';
  const code = config.serviceTypes?.find((entry) => entry.id === serviceTypeId && !entry.archived)?.code;
  if (!isServiceTypeCode(code)) {
    throw fail('Select a service type with a 2- to 4-letter code to create a work.', 422);
  }
  return code;
}

const turnoverColumns = 'work_turnover_day AS "workTurnoverDay", align_work_sequence AS "alignWorkSequence"';
async function workTurnoverPreference(tenantId) {
  const tenant = databaseEngine() === 'postgresql'
    ? (await query(`SELECT ${turnoverColumns} FROM tenants WHERE id=$1`, [tenantId])).rows[0]
    : await Tenant.findById(tenantId).select('workTurnoverDay alignWorkSequence').lean();
  if (!tenant) throw fail('Tenant not found.', 404);
  return {
    workTurnoverDay: tenant.workTurnoverDay ?? DEFAULT_WORK_TURNOVER_DAY,
    alignWorkSequence: tenant.alignWorkSequence === true
  };
}

async function saveWorkTurnoverPreference(tenantId, input) {
  const { workTurnoverDay, alignWorkSequence } = input || {};
  const preference = { workTurnoverDay, alignWorkSequence };
  const error = workTurnoverError(preference);
  if (error || workTurnoverDay === undefined || alignWorkSequence === undefined) {
    throw fail(error || 'Enter a turnover date and sequence alignment.');
  }
  const saved = databaseEngine() === 'postgresql'
    ? (await query('UPDATE tenants SET work_turnover_day=$2, align_work_sequence=$3, updated_at=now() WHERE id=$1',
      [tenantId, workTurnoverDay, alignWorkSequence])).rowCount
    : (await Tenant.updateOne({ _id: tenantId }, { $set: preference })).matchedCount;
  if (!saved) throw fail('Tenant not found.', 404);
  return preference;
}

async function saveSettings(tenantId, input) {
  const numbering = typeof input?.addServiceTypeCodeToWorkNumber === 'boolean';
  const updateExisting = input?.updateExistingWorkNumbers === true;
  if (Object.hasOwn(input || {}, 'updateExistingWorkNumbers') &&
      (!numbering || typeof input.updateExistingWorkNumbers !== 'boolean' || Object.hasOwn(input, 'layout') ||
        typeof input.projectSizeGrouping === 'boolean')) throw fail('Invalid work numbering settings.');
  if (numbering && databaseEngine() !== 'postgresql') {
    const lease = await withJobLease(`work-numbering:${tenantId}`, 10 * 60 * 1000,
      () => persistSettings(tenantId, input, updateExisting));
    if (!lease.acquired) throw fail('Work numbering is being updated. Try again shortly.', 409);
    return lease.value;
  }
  return persistSettings(tenantId, input, updateExisting);
}

async function persistSettings(tenantId, input, updateExisting) {
  const current = await settings(tenantId);
  const next = buildSettings(current, input);
  const conflict = () => fail('Settings changed. Reload and try again.', 409);
  if (databaseEngine() === 'postgresql') {
    const persist = async (runQuery) => {
      const result = await runQuery("UPDATE tenants SET work_field_settings=$2::jsonb WHERE id=$1 AND (work_field_settings->>'version')::int=$3",
        [tenantId, JSON.stringify(next), current.version]);
      if (!result.rowCount) throw conflict();
    };
    if (updateExisting) return withTransaction(async (client) => {
      await persist(client.query.bind(client));
      const workNumberUpdate = await updatePostgresWorkNumbers(client, tenantId, next);
      return { ...next, workNumberUpdate };
    });
    await persist(query);
    return next;
  }
  const version = current.version ? { 'workFieldSettings.version': current.version }
    : { 'workFieldSettings.version': { $in: [null, 0] } };
  const { matchedCount } = await Tenant.updateOne({ _id: tenantId, ...version }, { $set: { workFieldSettings: next } });
  if (!matchedCount) throw conflict();
  if (!updateExisting) return next;
  try {
    const workNumberUpdate = await updateMongoWorkNumbers(tenantId, next);
    return { ...next, workNumberUpdate };
  } catch (error) {
    console.error('[work-numbering] Could not finish updating existing work numbers', error.code);
    throw fail('Work numbering was saved. Save again and choose to update existing work numbers to finish.', 503);
  }
}

function validDate(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d\d-\d\d$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function normalize(field, value, prior) {
  const invalid = () => { throw fail(`${field.label}: invalid value.`); };
  if (value === null) return undefined;
  switch (field.type) {
    case 'text':
    case 'longText': {
      const cleaned = text(value, field.type === 'text' ? 300 : 6000);
      if (cleaned === null) return invalid();
      return cleaned || undefined;
    }
    case 'integer':
      if (Number.isSafeInteger(value)) return value;
      break;
    case 'decimal':
      if (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) return value;
      break;
    case 'date':
      if (validDate(value)) return value;
      break;
    case 'amount':
      if (object(value) && typeof value.amount === 'number' && Number.isFinite(value.amount) &&
          Math.abs(value.amount) <= 999999999999 && Math.abs(Math.round(value.amount * 100) / 100 - value.amount) < 1e-8 &&
          typeof value.currency === 'string' && /^[A-Z]{3}$/.test(value.currency)) return { amount: value.amount, currency: value.currency };
      break;
    case 'boolean':
      if (typeof value === 'boolean') return value;
      break;
    case 'list': {
      const selected = field.multiple ? value : [value];
      if (!Array.isArray(selected) || selected.length > 100 || new Set(selected).size !== selected.length) return invalid();
      const old = new Set(Array.isArray(prior) ? prior : [prior]);
      if (!selected.every((id) => field.options.some((option) => option.id === id && (!option.archived || old.has(id))))) return invalid();
      return selected.length ? value : undefined;
    }
  }
  return invalid();
}

function planValues(fields, status, previous, input, files = []) {
  if (input !== undefined && !object(input)) throw fail('Custom field values must be an object.');
  const active = new Map(fields.filter((field) => !field.archived).map((field) => [field.id, field]));
  const values = { ...previous };
  const uploads = new Map();
  for (const [id, value] of Object.entries(input || {})) {
    const field = active.get(id);
    if (!field) throw fail('A custom field is unavailable. Reload the work.');
    if (!relevant(field, status)) throw fail(`${field.label}: the card is unavailable for this status.`);
    const normalized = normalize(field, value, values[id]);
    if (normalized === undefined) delete values[id];
    else values[id] = normalized;
  }
  for (const file of files) {
    const id = /^file\.([0-9a-f-]+)$/.exec(file.fieldname)?.[1];
    const field = active.get(id);
    if (!field || field.type !== 'file' || !relevant(field, status) || uploads.has(id) || Object.hasOwn(input || {}, id) || !file.size) {
      throw fail('Invalid or empty custom field attachment.');
    }
    const name = String(file.originalname).replace(/[\\/\u0000-\u001f\u007f]+/g, '_').slice(0, 180).trim() || 'attachment';
    values[id] = { id: randomUUID(), name, size: file.size };
    uploads.set(id, file.buffer);
  }
  for (const field of active.values()) {
    if (field.required && relevant(field, status) && missing(values[field.id])) throw fail(`${field.label} is required.`, 422);
  }
  return { values, uploads };
}

async function saveValues(req, status, work, save, effective = {}) {
  const tenantId = req.scope.tenantId;
  const config = req.scope.tenantType === 'client' ? empty : await settings(tenantId);
  const previous = work.customFields || {};
  const selections = catalogSelections(config, work, req.body || {});
  let reporting = await workReporting(req, work.reporting || {}, config.projectSizeGrouping);
  if (req.scope.tenantType !== 'client') {
    const next = { ...work, ...req.body, ...effective, status, reporting };
    if (work.currency && next.currency !== work.currency && (work.id || work._id)) {
      const workId = String(work.id || work._id);
      const subPayments = databaseEngine() === 'postgresql'
        ? (await query('SELECT 1 FROM sub_work_items WHERE work_item_id=$1 AND tenant_id=$2 AND archived_at IS NULL AND paid_amount>0 LIMIT 1', [workId, tenantId])).rowCount
        : await require('../models/subWorkItem').exists({ workItemId: workId, tenantId, archivedAt: { $exists: false }, paidAmount: { $gt: 0 } });
      if (subPayments) throw fail('The currency cannot change after a sub-work payment.');
    }
    reporting = await lockWorkRates(work, { ...next, ...workBillingDates(next, work) });
  }
  const { values, uploads } = planValues(config.fields, status, previous, req.body?.customFields, req.files);
  const uploaded = [];
  let result;
  try {
    for (const [id, buffer] of uploads) {
      const key = storageKey(tenantId, values[id].id);
      await storage.uploadBuffer(key, buffer);
      uploaded.push(key);
    }
    result = await save(values, { ...selections, reporting }, config);
  } catch (error) {
    await Promise.allSettled(uploaded.map((key) => storage.deleteFile(key)));
    if (error.name === 'VersionError' || error.code === '40001') throw fail('The work changed. Reload and try again.', 409);
    throw error;
  }
  const retired = config.fields.filter((field) => field.type === 'file' && uid.test(previous[field.id]?.id || '') &&
    previous[field.id].id !== values[field.id]?.id);
  for (const field of retired) {
    await storage.deleteFile(storageKey(tenantId, previous[field.id].id)).catch((error) => {
      console.error('[work-fields] Retired attachment cleanup failed', error.code);
    });
  }
  return result;
}

async function download(req, res, work) {
  const field = (await settings(req.scope.tenantId)).fields.find((item) => item.id === req.params.fieldId && !item.archived && item.type === 'file');
  const file = work.customFields?.[field?.id];
  if (!field || !relevant(field, work.status) || !uid.test(file?.id || '')) throw fail('File not found.', 404);
  const key = storageKey(req.scope.tenantId, file.id);
  const result = await storage.openDownloadStream(key).catch((error) => {
    if (error.code === 'ENOENT') throw fail('File not found.', 404);
    throw error;
  });
  res.attachment(file.name);
  res.type('application/octet-stream');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Cache-Control', 'private, no-store');
  res.set('Content-Length', String(result.size));
  await pipeline(result.stream, res);
}

module.exports = { settings, saveSettings, saveValues, download, buildSettings, planValues, relevant, catalogSelections,
  workNumberPrefix, workTurnoverPreference, saveWorkTurnoverPreference };
