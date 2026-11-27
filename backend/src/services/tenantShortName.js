function normalizeTenantShortName(value) {
  if (value === undefined || value === null) return value;
  if (typeof value === 'string' && value.trim().length <= 40) return value.trim() || null;
  throw Object.assign(new Error('Tenant short name must be text up to 40 characters.'), { statusCode: 400 });
}

module.exports = { normalizeTenantShortName };
