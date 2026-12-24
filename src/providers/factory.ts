import type { ProviderAccount } from '../types';
import { ForgejoProvider } from './forgejo';
import { GitHubProvider } from './github';
import { GitLabProvider } from './gitlab';
import type { HttpTransport, SleepFn } from './http';
import type { GitForgeProvider } from './provider';

export interface ProviderFactoryOptions {
	transport?: HttpTransport;
	sleep?: SleepFn;
}

export function createForgeProvider(
	account: ProviderAccount,
	token: string,
	options: ProviderFactoryOptions = {},
): GitForgeProvider {
	const clientOptions = {
		apiBaseUrl: account.apiBaseUrl,
		token,
		allowInsecureLocalhost: account.allowInsecureLocalhost,
		transport: options.transport,
		sleep: options.sleep,
	};

	switch (account.kind) {
		case 'github':
			return new GitHubProvider(clientOptions);
		case 'gitlab':
			return new GitLabProvider(clientOptions);
		case 'forgejo':
			return new ForgejoProvider(clientOptions);
	}
}
