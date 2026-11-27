import { CommonModule } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MAT_DIALOG_DATA, MatDialogModule, MatDialogRef } from '@angular/material/dialog';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { UiTextPipe } from '../../i18n/ui-text.pipe';
import { AdminService, AdminTenant, TenantDeletionImpact } from '../../services/admin.service';

const labels: Record<string, string> = {
  users: 'User accounts',
  userMemberships: 'User memberships to remove',
  clients: 'Client companies',
  clientMemberships: 'Client memberships to remove',
  works: 'Works',
  subWorks: 'Sub-works',
  documents: 'Work documents',
  sequences: 'Work sequences',
  statusChanges: 'Work status changes',
  dashboards: 'Work dashboard snapshots',
  effortProjects: 'Effort projects',
  effortTasks: 'Effort tasks',
  effortSessions: 'Time entries',
  domains: 'Domain monitors',
  domainOperations: 'Domain operations',
  domainChecks: 'Domain checks',
  domainRollups: 'Domain rollups',
  pageSpeedScans: 'PageSpeed scans',
  domainReports: 'Cached domain reports',
  domainPdfs: 'Cached domain PDFs',
  licenses: 'Licenses',
  licenseEvents: 'License events',
  webhookDeliveries: 'Webhook deliveries',
  notifications: 'Email notification records',
  sessions: 'Sign-in sessions',
  mfa: 'MFA records'
};

@Component({
  standalone: true,
  imports: [CommonModule, MatButtonModule, MatDialogModule, MatProgressSpinnerModule, UiTextPipe],
  template: `
    <h2 mat-dialog-title>{{ 'Delete tenant' | uiText }}</h2>
    <mat-dialog-content>
      <p>{{ 'Permanently delete {0}?' | uiText: tenantName() }}</p>
      @if (busy()) {
        <mat-spinner diameter="28" [attr.aria-label]="'Loading' | uiText"></mat-spinner>
      }
      @if (error()) {
        <p role="alert">{{ error() | uiText }}</p>
      }
      @if (impact()) {
        @if (rows().length) {
          <p>{{ 'The following records and memberships will be removed.' | uiText }}</p>
          <dl>
            @for (row of rows(); track row.key) {
              <dt>{{ row.label | uiText }}</dt><dd>{{ row.count | number }}</dd>
            }
          </dl>
        } @else {
          <p>{{ 'There are no related records.' | uiText }}</p>
        }
        <p>{{ 'This action is permanent.' | uiText }}</p>
      }
    </mat-dialog-content>
    <mat-dialog-actions align="end">
      <button mat-button mat-dialog-close [disabled]="deleting()" cdkFocusInitial>{{ 'Cancel' | uiText }}</button>
      @if (!impact() && error()) {
        <button mat-button (click)="load()" [disabled]="busy()">{{ 'Retry' | uiText }}</button>
      }
      <button mat-flat-button color="warn" type="button" (click)="remove()" [disabled]="busy() || !impact()">
        {{ 'Delete permanently' | uiText }}
      </button>
    </mat-dialog-actions>
  `,
  styles: [`
    dl { display: grid; grid-template-columns: 1fr auto; gap: 6px 16px; }
    dd { margin: 0; text-align: end; font-variant-numeric: tabular-nums; }
  `]
})
export class TenantDeleteDialogComponent {
  private readonly admin = inject(AdminService);
  private readonly dialog = inject(MatDialogRef<TenantDeleteDialogComponent, { failedFiles: number }>);
  private readonly tenant = inject<AdminTenant>(MAT_DIALOG_DATA);
  readonly busy = signal(false);
  readonly deleting = signal(false);
  readonly error = signal('');
  readonly impact = signal<TenantDeletionImpact | null>(null);
  readonly tenantName = computed(() => {
    const tenant = this.impact()?.tenant || this.tenant;
    return tenant.displayName || tenant.name;
  });
  readonly rows = computed(() => {
    const counts = this.impact()?.counts || {};
    return Object.entries(labels).filter(([key]) => counts[key] > 0)
      .map(([key, label]) => ({ key, label, count: counts[key] }));
  });

  constructor() {
    this.load();
  }

  load(): void {
    this.busy.set(true);
    this.error.set('');
    this.admin.tenantDeletionImpact(this.tenant.id).subscribe({
      next: (impact) => {
        this.impact.set(impact);
        this.busy.set(false);
      },
      error: (error) => {
        this.error.set(error.status === 503
          ? 'Tenant deletion requires MongoDB transaction support.'
          : 'The deletion summary could not be loaded.');
        this.busy.set(false);
      }
    });
  }

  remove(): void {
    const impact = this.impact();
    if (!impact || this.busy()) return;
    this.error.set('');
    this.busy.set(true);
    this.deleting.set(true);
    this.dialog.disableClose = true;
    this.admin.deleteTenant(this.tenant.id, impact.confirmation).subscribe({
      next: (result) => this.dialog.close(result),
      error: (error) => {
        this.busy.set(false);
        this.deleting.set(false);
        this.dialog.disableClose = false;
        if (error.status === 409 && error.error?.impact) {
          this.impact.set(error.error.impact);
          this.error.set('The deletion summary changed. Review the updated counts.');
        } else {
          this.error.set('The tenant could not be deleted.');
        }
      }
    });
  }
}
