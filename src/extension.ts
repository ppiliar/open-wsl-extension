import * as vscode from 'vscode';
import Log from './common/logger';
import { RemoteWSLResolver, REMOTE_WSL_AUTHORITY, getDistroFromAuthority } from './authResolver';
import { promptOpenRemoteWSLWindow, restartRemoteServer } from './commands';
import { DistroItem, DistroTreeDataProvider } from './distroTreeView';
import { getRemoteWorkspaceLocationData, RemoteLocationHistory } from './remoteLocationHistory';
import { ServerRestartSignal } from './serverRestartSignal';
import { WSLManager } from './wsl/wslManager';
import { isWindows } from './common/platform';

export async function activate(context: vscode.ExtensionContext) {
    if (!isWindows) {
        return;
    }

    const logger = new Log('Open WSL');
    context.subscriptions.push(logger);

    const wslManager = new WSLManager(logger);
    const remoteWSLResolver = new RemoteWSLResolver(wslManager, logger);
    context.subscriptions.push(vscode.workspace.registerRemoteAuthorityResolver(REMOTE_WSL_AUTHORITY, remoteWSLResolver));
    context.subscriptions.push(remoteWSLResolver);

    const restartSignal = new ServerRestartSignal(context.globalStorageUri.fsPath, logger);
    context.subscriptions.push(restartSignal);

    const locationHistory = new RemoteLocationHistory(context);
    const locationData = getRemoteWorkspaceLocationData();
    if (locationData) {
        await locationHistory.addLocation(locationData[0], locationData[1]);
    }

    const distroTreeDataProvider = new DistroTreeDataProvider(locationHistory, wslManager);
    context.subscriptions.push(vscode.window.createTreeView('wslTargets', { treeDataProvider: distroTreeDataProvider }));
    context.subscriptions.push(distroTreeDataProvider);

    context.subscriptions.push(vscode.commands.registerCommand('openwsl.connect', () => promptOpenRemoteWSLWindow(wslManager, true, true)));
    context.subscriptions.push(vscode.commands.registerCommand('openwsl.connectInNewWindow', () => promptOpenRemoteWSLWindow(wslManager, true, false)));
    context.subscriptions.push(vscode.commands.registerCommand('openwsl.connectUsingDistro', () => promptOpenRemoteWSLWindow(wslManager, false, true)));
    context.subscriptions.push(vscode.commands.registerCommand('openwsl.connectUsingDistroInNewWindow', () => promptOpenRemoteWSLWindow(wslManager, false, false)));
    context.subscriptions.push(vscode.commands.registerCommand('openwsl.showLog', () => logger.show()));
    context.subscriptions.push(vscode.commands.registerCommand('openwsl.restartServer', (item?: DistroItem) => {
        const currentDistro = remoteWSLResolver.activeDistro ?? getDistroFromAuthority(vscode.env.remoteAuthority);
        return restartRemoteServer(wslManager, logger, restartSignal, item?.name, currentDistro);
    }));
}

export function deactivate() {
}
