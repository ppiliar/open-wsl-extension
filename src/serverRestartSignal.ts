import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { getDistroFromAuthority, normalizeDistroName } from './authResolver';
import { Disposable } from './common/disposable';
import { Logger } from './common/logger';

const SIGNAL_FILE = 'server-restart.json';
const SIGNAL_MAX_AGE_MS = 30_000;

interface ServerRestartPayload {
    distro: string;
    nonce: string;
    time: number;
}

export class ServerRestartSignal extends Disposable {
    private readonly signalPath: string;
    private readonly ownNonces = new Set<string>();
    private lastHandledNonce: string | undefined;
    private reloading = false;

    constructor(storageDir: string, private readonly logger: Logger) {
        super();
        this.signalPath = path.join(storageDir, SIGNAL_FILE);

        try {
            fs.mkdirSync(storageDir, { recursive: true });
            const watcher = fs.watch(storageDir, (_event, filename) => {
                if (filename === SIGNAL_FILE) {
                    void this.onSignalChanged();
                }
            });
            watcher.on('error', (err) => {
                this.logger.trace(`Server restart signal watcher error: ${err.message}`);
            });
            this._register({ dispose: () => watcher.close() });
        } catch (err: unknown) {
            this.logger.warn('Could not watch for server restart signals from other windows', err);
        }
    }

    public async notify(distro: string): Promise<void> {
        const payload: ServerRestartPayload = {
            distro: normalizeDistroName(distro),
            nonce: crypto.randomUUID(),
            time: Date.now(),
        };
        this.ownNonces.add(payload.nonce);
        try {
            await fs.promises.writeFile(this.signalPath, JSON.stringify(payload), 'utf8');
        } catch (err: unknown) {
            this.logger.warn('Could not notify other windows about server restart', err);
        }
    }

    private async onSignalChanged(): Promise<void> {
        let payload: ServerRestartPayload;
        try {
            payload = JSON.parse(await fs.promises.readFile(this.signalPath, 'utf8'));
        } catch {
            // File may be mid-write; a follow-up change event delivers the full content.
            return;
        }

        if (!payload?.nonce || payload.nonce === this.lastHandledNonce || this.ownNonces.has(payload.nonce)) {
            return;
        }
        this.lastHandledNonce = payload.nonce;

        if (Date.now() - payload.time > SIGNAL_MAX_AGE_MS) {
            return;
        }

        const currentDistro = getDistroFromAuthority(vscode.env.remoteAuthority);
        if (!currentDistro || normalizeDistroName(currentDistro) !== payload.distro || this.reloading) {
            return;
        }

        this.reloading = true;
        this.logger.info(`Remote server in "${payload.distro}" was restarted from another window; reloading`);
        await vscode.commands.executeCommand('workbench.action.reloadWindow');
    }
}
