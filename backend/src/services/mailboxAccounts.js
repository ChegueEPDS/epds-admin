const systemMail = require('./mailService');
const { GraphMailService } = systemMail;
const { createGraphClient } = require('./graphClient');

const accounts = new Map([
  ['system', { id: 'system', label: 'ExWorks', address: systemMail.defaultSender || null, service: systemMail }]
]);

const defaultLabels = new Map([
  ['EXVA', 'ExVA'],
  ['EXNB_UPLOADER', 'ExNB uploader']
]);

for (const id of new Set((process.env.MAILBOX_ACCOUNTS || '').split(',').map((entry) => entry.trim()).filter(Boolean))) {
  if (!/^[A-Z][A-Z0-9_]*$/.test(id)) {
    console.warn('[mailbox] Ignoring invalid account identifier in MAILBOX_ACCOUNTS');
    continue;
  }
  const prefix = `MAILBOX_${id}_`;
  const address = process.env[prefix + 'UPN']?.trim();
  const tenantId = process.env[prefix + 'TENANT_ID']?.trim();
  const clientId = process.env[prefix + 'CLIENT_ID']?.trim();
  const clientSecret = process.env[prefix + 'CLIENT_SECRET'];
  if (!address || !tenantId || !clientId || !clientSecret?.trim()) {
    console.warn(`[mailbox] Skipping ${id}: UPN, TENANT_ID, CLIENT_ID and CLIENT_SECRET are required`);
    continue;
  }

  let client;
  const service = new GraphMailService({
    sender: address,
    graphClient: () => client ??= createGraphClient({ tenantId, clientId, clientSecret })
  });
  accounts.set(id, { id, label: process.env[prefix + 'LABEL']?.trim() || defaultLabels.get(id) || id, address, service });
}

exports.list = () => Array.from(accounts.values(), ({ id, label, address }) => ({ id, label, address }));
exports.get = (id) => accounts.get(id);
