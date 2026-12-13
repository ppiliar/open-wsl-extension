import * as vscode from 'vscode';
import Log from './common/logger';
import { installCodeServer, ServerInstallError } from './serverSetup';
import { createWSLBridgeConnection } from './wsl/wslBridge';
import { WSLManager } from './wsl/wslManager';

export const REMOTE_WSL_AUTHORITY = 'wsl';

export function getRemoteAuthority(distro: string) {
    return `${REMOTE_WSL_AUTHORITY}+${distro}`;
}

export function getDistroFromAuthority(authority: string | undefined): string | undefined {
    if (!authority) {
        return undefined;
    }
    const plusIdx = authority.indexOf('+');
    if (plusIdx <= 0) {
        return undefined;
    }
    const type = authority.slice(0, plusIdx);
    if (type !== REMOTE_WSL_AUTHORITY) {
        return undefined;
    }
    return authority.slice(plusIdx + 1) || undefined;
}

export class RemoteWSLResolver implements vscode.RemoteAuthorityResolver, vscode.Disposable {

    private labelFormatterDisposable: vscode.Disposable | undefined;
    private _activeDistro: string | undefined;

    constructor(
        private readonly wslManager: WSLManager,
        private readonly logger: Log
    ) {
    }

    public get activeDistro(): string | undefined {
        return this._activeDistro;
    }

    resolve(authority: string, context: vscode.RemoteAuthorityResolverContext): Thenable<vscode.ResolverResult> {
        const distroName = getDistroFromAuthority(authority);
        if (!distroName) {
            throw vscode.RemoteAuthorityResolverError.NotAvailable(`Invalid authority for WSL resolver: ${authority}`);
        }

        this._activeDistro = distroName;
        const log = this.logger.scoped(distroName);
        log.info(`Resolving WSL remote authority '${authority}' (attempt #${context.resolveAttempt})`);

        const remoteWSLConfig = vscode.workspace.getConfiguration('remote.WSL');
        const serverDownloadUrlTemplate = remoteWSLConfig.get<string>('serverDownloadUrlTemplate');

        return vscode.window.withProgress({
            title: `Setting up WSL Distro: ${distroName}`,
            location: vscode.ProgressLocation.Notification,
            cancellable: false
        }, async () => {
            try {
                const installResult = await installCodeServer(this.wslManager, distroName, serverDownloadUrlTemplate, log);

                this.labelFormatterDisposable?.dispose();
                this.labelFormatterDisposable = vscode.workspace.registerResourceLabelFormatter({
                    scheme: 'vscode-remote',
                    authority: `${REMOTE_WSL_AUTHORITY}+*`,
                    formatting: {
                        label: '${path}',
                        separator: '/',
                        tildify: true,
                        workspaceSuffix: `WSL: ${distroName}`,
                        workspaceTooltip: `Running in ${distroName}`
                    }
                });

                return new vscode.ManagedResolvedAuthority(
                    () => createWSLBridgeConnection(
                        distroName,
                        installResult.nodePath,
                        installResult.listeningOn,
                        log,
                        (args) => this.wslManager.spawnRaw(args)
                    ),
                    installResult.connectionToken
                );
            } catch (e: unknown) {
                log.error('Error resolving WSL remote authority', e);

                const isPermanent = e instanceof ServerInstallError && !e.transient;
                if (!isPermanent) {
                    const message = e instanceof Error ? e.message : String(e);
                    throw vscode.RemoteAuthorityResolverError.TemporarilyNotAvailable(message);
                }

                if (context.resolveAttempt !== 1) {
                    throw vscode.RemoteAuthorityResolverError.NotAvailable(e.message);
                }

                this.logger.show();

                const closeRemote = 'Close Remote';
                const retry = 'Retry';
                const result = await vscode.window.showErrorMessage(
                    `Could not establish connection to WSL distro "${distroName}"`,
                    { modal: true },
                    closeRemote,
                    retry
                );
                if (result === closeRemote) {
                    await vscode.commands.executeCommand('workbench.action.remote.close');
                } else if (result === retry) {
                    await vscode.commands.executeCommand('workbench.action.reloadWindow');
                }

                throw vscode.RemoteAuthorityResolverError.NotAvailable(e.message, true);
            }
        });
    }

    dispose() {
        this.labelFormatterDisposable?.dispose();
    }
}
