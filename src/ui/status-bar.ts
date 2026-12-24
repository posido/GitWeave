import type { LocalePreference } from '../types';
import { translate } from '../i18n';

export type StatusBarState = 'ready' | 'syncing' | 'paused' | 'error' | 'action-needed' | 'synced';

export class GitWeaveStatusBar {
	private readonly itemEl: HTMLElement;
	private readonly dotEl: HTMLElement;
	private readonly labelEl: HTMLElement;

	constructor(statusBarEl: HTMLElement, onClick: () => void) {
		this.itemEl = statusBarEl;
		this.itemEl.addClass('gitweave-status-bar');
		this.itemEl.tabIndex = 0;
		this.itemEl.setAttribute('role', 'button');
		this.dotEl = this.itemEl.createSpan({ cls: 'gitweave-status-dot' });
		this.labelEl = this.itemEl.createSpan({ cls: 'gitweave-status-label' });
		this.itemEl.addEventListener('click', () => {
			onClick();
		});
		this.itemEl.addEventListener('keydown', (event: KeyboardEvent) => {
			if (event.key === 'Enter' || event.key === ' ') {
				event.preventDefault();
				onClick();
			}
		});
	}

	update(state: StatusBarState, locale: LocalePreference, detail?: string): void {
		this.dotEl.removeClass(
			'is-ready',
			'is-syncing',
			'is-paused',
			'is-error',
			'is-action',
			'is-synced',
		);

		switch (state) {
			case 'ready':
				this.dotEl.addClass('is-ready');
				this.labelEl.setText(`GitWeave: ${translate(locale, 'statusReady')}`);
				break;
			case 'syncing':
				this.dotEl.addClass('is-syncing');
				this.labelEl.setText(`GitWeave: ${translate(locale, 'statusSyncing')}`);
				break;
			case 'paused':
				this.dotEl.addClass('is-paused');
				this.labelEl.setText(`GitWeave: ${translate(locale, 'statusPaused')}`);
				break;
			case 'error':
				this.dotEl.addClass('is-error');
				this.labelEl.setText(`GitWeave: ${translate(locale, 'statusError')}`);
				break;
			case 'action-needed':
				this.dotEl.addClass('is-action');
				this.labelEl.setText(`GitWeave: ${translate(locale, 'statusNeedsAction')}`);
				break;
			case 'synced':
				this.dotEl.addClass('is-synced');
				this.labelEl.setText(
					`GitWeave: ${detail ? translate(locale, 'statusSyncedAt', { time: detail }) : translate(locale, 'statusSyncedJustNow')}`,
				);
				break;
		}
	}
}
