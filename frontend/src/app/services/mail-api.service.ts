import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { environment } from '../../environments/environment';

export type MailboxAccount = {
  id: string;
  label: string;
  address: string | null;
};

type MailboxPage = {
  mailbox: string | null;
  folder: string;
  items: unknown[];
  hasMore: boolean;
  nextOlderDate?: string | null;
};

@Injectable({ providedIn: 'root' })
export class MailApiService {
  private base = environment.apiBaseUrl;

  constructor(private http: HttpClient) {}

  listAccounts() {
    return this.http.get<{ accounts: MailboxAccount[] }>(`${this.base}/mailbox/accounts`);
  }

  sendMail(payload: {
    to: string | string[];
    subject: string;
    html: string;
    cc?: string[];
    bcc?: string[];
    attachments?: { name: string; bytes: string; contentType?: string }[];
  }, account = 'system') {
    return this.http.post<{ ok: boolean }>(`${this.base}/mail/send`, payload, { params: { account } });
  }

  listMailbox(folder: 'inbox' | 'sentitems', top = 25, skip = 0, account = 'system') {
    return this.http.get<MailboxPage>(`${this.base}/mailbox`, { params: { folder, top, skip, account } });
  }

  listMailboxRange(folder: 'inbox' | 'sentitems', since: string, before: string, account = 'system') {
    return this.http.get<MailboxPage>(`${this.base}/mailbox`, { params: { folder, since, before, account } });
  }

  getMailboxMessage(id: string, account = 'system') {
    return this.http.get<{ mailbox: string | null; item: unknown }>(
      `${this.base}/mailbox/${encodeURIComponent(id)}`, { params: { account } }
    );
  }

  forwardMessage(id: string, payload: { to: string[]; comment: string }, account = 'system') {
    return this.http.post<{ ok: boolean }>(`${this.base}/mailbox/${encodeURIComponent(id)}/forward`, payload, { params: { account } });
  }
}
