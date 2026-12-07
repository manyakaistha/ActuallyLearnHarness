export interface DataSyncSettings {
	enabled: boolean;
	remote: string;
	pullOnStartup: boolean;
	pushAutomatically: boolean;
}

export interface DataSyncNotice {
	path: string;
	copy: string;
	at: string;
	message: string;
}

export interface DataSyncStatus extends DataSyncSettings {
	branch: string | null;
	ahead: number;
	behind: number;
	dirtyCount: number;
	lastPull: string | null;
	lastPush: string | null;
	lastError: string | null;
	notices: DataSyncNotice[];
	running: boolean;
}
