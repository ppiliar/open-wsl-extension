import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

let vscodeProductJson: any;
async function getVSCodeProductJson() {
    if (!vscodeProductJson) {
        const productJsonStr = await fs.promises.readFile(path.join(vscode.env.appRoot, 'product.json'), 'utf8');
        vscodeProductJson = JSON.parse(productJsonStr);
    }

    return vscodeProductJson;
}

export interface IServerConfig {
    version: string;
    commit: string;
    quality?: string;
    release?: string; // vscodium-like specific
    serverApplicationName: string;
    serverDataFolderName: string;
    serverDownloadUrlTemplate?: string; // vscodium-like specific
}

export async function getVSCodeServerConfig(): Promise<IServerConfig> {
    const productJson = await getVSCodeProductJson();

    const missingFields: string[] = [];
    if (!productJson.commit || typeof productJson.commit !== 'string') {
        missingFields.push('commit');
    }
    if (!productJson.serverApplicationName || typeof productJson.serverApplicationName !== 'string') {
        missingFields.push('serverApplicationName');
    }
    if (!productJson.serverDataFolderName || typeof productJson.serverDataFolderName !== 'string') {
        missingFields.push('serverDataFolderName');
    }

    if (missingFields.length > 0) {
        throw new Error(`Invalid editor product.json: missing required field(s): ${missingFields.join(', ')}`);
    }

    return {
        version: vscode.version.split('-')[0],
        commit: productJson.commit,
        quality: productJson.quality,
        release: productJson.release,
        serverApplicationName: productJson.serverApplicationName,
        serverDataFolderName: productJson.serverDataFolderName,
        serverDownloadUrlTemplate: productJson.serverDownloadUrlTemplate
    };
}
