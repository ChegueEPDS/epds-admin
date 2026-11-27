const { randomUUID } = require('node:crypto');
const { brandMail, escapeHtml, forwardedMail } = require('./mailTemplates');
const { getGraphClient } = require('./graphClient');
const { fetch } = require('undici');

class GraphMailService {
  constructor({ sender = process.env.MAIL_SENDER_UPN, graphClient = getGraphClient } = {}) {
    this.defaultSender = sender;
    this.graphClient = graphClient;
    this.saveToSent = String(process.env.MAIL_SAVE_TO_SENT || 'true').toLowerCase() === 'true';
    this.inlineLogo = String(process.env.MAIL_INLINE_LOGO || 'false').toLowerCase() === 'true';
    this.inlineLogoTimeoutMs = Number(process.env.MAIL_INLINE_LOGO_TIMEOUT_MS || 5000);
  }

  get client() {
    return this.graphClient();
  }

  static logoCache = new Map();

  recipients(list) {
    return (Array.isArray(list) ? list : [list])
      .map((address) => String(address || '').trim())
      .filter(Boolean)
      .map((address) => ({ emailAddress: { address } }));
  }

  attachment({ name, bytes, contentType, isInline, contentId }) {
    return {
      '@odata.type': '#microsoft.graph.fileAttachment',
      name,
      contentType: contentType || 'application/octet-stream',
      contentBytes: bytes,
      ...(isInline ? { isInline: true } : {}),
      ...(contentId ? { contentId: String(contentId) } : {})
    };
  }

  async fetchBase64(url, timeoutMs) {
    const cached = GraphMailService.logoCache.get(url);
    if (cached) return cached;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) return null;
      const bytesBase64 = Buffer.from(await res.arrayBuffer()).toString('base64');
      const record = {
        bytesBase64,
        contentType: res.headers.get('content-type') || 'application/octet-stream',
        name: url.split('/').pop() || 'inline.bin'
      };
      GraphMailService.logoCache.set(url, record);
      return record;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async maybeInlineLogo({ html, attachments }) {
    if (!this.inlineLogo) return { html, attachments };
    const inputHtml = String(html || '');
    const logoUrl = [
      'https://certs.atexdb.eu/public/logo.svg',
    ].find((url) => inputHtml.includes(url));
    if (!logoUrl) return { html, attachments };

    const logo = await this.fetchBase64(logoUrl, this.inlineLogoTimeoutMs);
    if (!logo) return { html, attachments };

    const contentId = 'tenant-logo';
    return {
      html: inputHtml.split(logoUrl).join(`cid:${contentId}`),
      attachments: [
        ...(attachments || []),
        { name: logo.name, bytes: logo.bytesBase64, contentType: logo.contentType, isInline: true, contentId }
      ]
    };
  }

  async sendMail({ to, subject, html, branding, from, cc = [], bcc = [], attachments = [] }, saveToSent = this.saveToSent) {
    const sender = from || this.defaultSender;
    if (!sender) throw new Error('MAIL_SENDER_UPN is not set');
    const legacy = await this.maybeInlineLogo({ html, attachments });
    const final = brandMail({ subject, ...legacy, branding }, randomUUID());
    const message = {
      subject: subject || '',
      body: { contentType: 'HTML', content: final.html || '' },
      toRecipients: this.recipients(to),
      ...(cc.length ? { ccRecipients: this.recipients(cc) } : {}),
      ...(bcc.length ? { bccRecipients: this.recipients(bcc) } : {}),
      ...(final.attachments.length ? { attachments: final.attachments.map((a) => this.attachment(a)) } : {})
    };
    await this.client.api(`/users/${encodeURIComponent(sender)}/sendMail`).post({
      message,
      saveToSentItems: saveToSent
    });
  }

  async listMailboxMessages({ folder = 'inbox', top = 25, skip = 0 } = {}) {
    const { request } = this.mailboxListRequest(folder);
    const resp = await request
      .top(Math.min(Math.max(Number(top) || 25, 1), 100))
      .skip(Math.max(Number(skip) || 0, 0))
      .get();
    return { items: Array.isArray(resp?.value) ? resp.value : [], hasMore: Boolean(resp?.['@odata.nextLink']) };
  }

  async listMailboxMessagesInRange({ folder, since, before }) {
    const { request, dateField } = this.mailboxListRequest(folder);
    // The first message before the range tells the UI where to resume across quiet days.
    let page = await request.filter(`${dateField} lt ${before.toISOString()}`).top(100).get();
    const items = [];
    const startTime = since.getTime();
    while (page) {
      for (const item of page.value || []) {
        if (Date.parse(item[dateField]) < startTime) {
          return { items, hasMore: true, nextOlderDate: item[dateField] };
        }
        items.push(item);
      }
      const nextLink = page['@odata.nextLink'];
      page = nextLink ? await this.client.api(nextLink).get() : null;
    }
    return { items, hasMore: false, nextOlderDate: null };
  }

  mailboxListRequest(folder) {
    const sender = this.defaultSender;
    if (!sender) throw new Error('MAIL_SENDER_UPN is not set');
    const normalizedFolder = String(folder || 'inbox').trim().toLowerCase();
    if (!new Set(['inbox', 'sentitems']).has(normalizedFolder)) throw new Error('Unsupported folder');
    const dateField = normalizedFolder === 'sentitems' ? 'sentDateTime' : 'receivedDateTime';
    const request = this.client
      .api(`/users/${encodeURIComponent(sender)}/mailFolders/${normalizedFolder}/messages`)
      .select('id,subject,from,sender,toRecipients,receivedDateTime,sentDateTime,isRead,importance,bodyPreview,hasAttachments,conversationId')
      .orderby(`${dateField} DESC`);
    return { request, dateField };
  }

  mailboxMessagePath(id) {
    const sender = this.defaultSender;
    if (!sender) throw new Error('MAIL_SENDER_UPN is not set');
    return `/users/${encodeURIComponent(sender)}/messages/${encodeURIComponent(String(id))}`;
  }

  async getMailboxMessage(id) {
    return this.client
      .api(this.mailboxMessagePath(id))
      .select('id,subject,from,sender,toRecipients,ccRecipients,bccRecipients,receivedDateTime,sentDateTime,isRead,importance,bodyPreview,hasAttachments,body,internetMessageId,conversationId')
      .get();
  }

  async forwardMailboxMessage(id, { to, comment }) {
    const client = this.client;
    const draft = await client.api(`${this.mailboxMessagePath(id)}/createForward`).post({
      toRecipients: this.recipients(to)
    });
    const path = this.mailboxMessagePath(draft.id);
    try {
      const body = draft.body || (await client.api(path).select('body').get()).body;
      if (typeof body?.content !== 'string') throw new Error('Forward draft body is missing');
      const original = body.contentType?.toLowerCase() === 'html'
        ? body.content.match(/<body\b[^>]*>([\s\S]*)<\/body\s*>/i)?.[1] ?? body.content
        : escapeHtml(body.content).replace(/\r?\n/g, '<br>');
      const branded = brandMail(forwardedMail(comment, original), randomUUID());
      await client.api(path).patch({ body: { contentType: 'HTML', content: branded.html } });
      await client.api(`${path}/attachments`).post(this.attachment(branded.attachments[0]));
      await client.api(`${path}/send`).post();
    } catch (error) {
      await client.api(path).delete().catch(() => {});
      throw error;
    }
  }
}

module.exports = new GraphMailService();
module.exports.GraphMailService = GraphMailService;
