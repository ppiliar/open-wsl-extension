import * as crypto from 'crypto';
import { Logger } from './common/logger';
import { loadScript } from './scripts';
import { getVSCodeServerConfig, IServerConfig } from './serverConfig';
import { WSLCommandResult, WSLManager } from './wsl/wslManager';

export interface ServerInstallOptions {
    id: string;
    quality?: string;
    commit: string;
    version: string;
    release?: string; // vscodium specific
    serverApplicationName: string;
    serverDataFolderName: string;
    serverDownloadUrlTemplate: string;
    connectionToken?: string;
}

export interface ServerInstallResult {
    exitCode: number;
    listeningOn: number;
    connectionToken: string;
    nodePath: string;
    serverPid: number;
    logFile: string;
    osReleaseId: string;
    arch: string;
}

export class ServerInstallError extends Error {
    constructor(message: string, public readonly transient: boolean = false) {
        super(message);
        this.name = 'ServerInstallError';
    }
}

const DEFAULT_DOWNLOAD_URL_TEMPLATE = 'https://github.com/VSCodium/vscodium/releases/download/${version}.${release}/vscodium-reh-${os}-${arch}-${version}.${release}.tar.gz';
const INSTALL_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_MS = 30_000;

export function resolveDownloadUrlTemplate(configuredTemplate: string | undefined, serverConfig: IServerConfig): string {
    if (configuredTemplate) {
        return configuredTemplate;
    }
    if (serverConfig.serverDownloadUrlTemplate) {
        return serverConfig.serverDownloadUrlTemplate;
    }
    if (serverConfig.release) {
        return DEFAULT_DOWNLOAD_URL_TEMPLATE;
    }
    throw new ServerInstallError(
        'No server download URL template found in product.json. Set "remote.WSL.serverDownloadUrlTemplate" in your editor settings.',
        false
    );
}

export function buildInstallScriptCommand(options: ServerInstallOptions): { script: string; args: string[]; env: Record<string, string> } {
    const script = loadScript('server.sh');
    const env: Record<string, string> = {
        SCRIPT_ID: options.id,
        DISTRO_VERSION: options.version,
        DISTRO_COMMIT: options.commit,
        DISTRO_QUALITY: options.quality ?? '',
        DISTRO_VSCODIUM_RELEASE: options.release ?? '',
        SERVER_APP_NAME: options.serverApplicationName,
        SERVER_DATA_FOLDER_NAME: options.serverDataFolderName,
        SERVER_DOWNLOAD_URL_TEMPLATE: options.serverDownloadUrlTemplate,
        SERVER_CONNECTION_TOKEN: options.connectionToken || crypto.randomUUID(),
    };
    return { script, args: ['install'], env };
}

export function buildStopScriptCommand(options: {
    id: string;
    commit: string;
    serverApplicationName: string;
    serverDataFolderName: string;
}): { script: string; args: string[]; env: Record<string, string> } {
    const script = loadScript('server.sh');
    const env: Record<string, string> = {
        SCRIPT_ID: options.id,
        DISTRO_COMMIT: options.commit,
        SERVER_APP_NAME: options.serverApplicationName,
        SERVER_DATA_FOLDER_NAME: options.serverDataFolderName,
    };
    return { script, args: ['stop'], env };
}

export async function installCodeServer(
    wslManager: WSLManager,
    distroName: string,
    serverDownloadUrlTemplate: string | undefined,
    logger: Logger
): Promise<ServerInstallResult> {
    const scriptId = crypto.randomBytes(12).toString('hex');

    let vscodeServerConfig;
    try {
        vscodeServerConfig = await getVSCodeServerConfig();
    } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        throw new ServerInstallError(message, false);
    }

    logger.info(
        `Resolved server config: app=${vscodeServerConfig.serverApplicationName}, version=${vscodeServerConfig.version}, quality=${vscodeServerConfig.quality ?? 'none'}, commit=${vscodeServerConfig.commit}, release=${vscodeServerConfig.release ?? 'none'}, dataDir=${vscodeServerConfig.serverDataFolderName}`
    );

    const resolvedTemplate = resolveDownloadUrlTemplate(serverDownloadUrlTemplate, vscodeServerConfig);

    const installOptions: ServerInstallOptions = {
        id: scriptId,
        version: vscodeServerConfig.version,
        commit: vscodeServerConfig.commit,
        quality: vscodeServerConfig.quality,
        release: vscodeServerConfig.release,
        serverApplicationName: vscodeServerConfig.serverApplicationName,
        serverDataFolderName: vscodeServerConfig.serverDataFolderName,
        serverDownloadUrlTemplate: resolvedTemplate,
        connectionToken: crypto.randomUUID(),
    };

    const { script, args, env } = buildInstallScriptCommand(installOptions);
    logger.info(`Ensuring WSL server is running (commit=${installOptions.commit})`);

    const resp = await wslManager.execScript(script, env, distroName, args);

    let commandOutput: { stdout: string; stderr: string; exitCode: number };
    try {
        commandOutput = await waitForWSLCommand(resp, INSTALL_TIMEOUT_MS, 'Server install/start');
    } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error(message, formatCommandOutputForLog(resp.stdout, resp.stderr));
        throw new ServerInstallError(message, true);
    }

    if (commandOutput.stderr) {
        logger.trace('Server install command stderr:', commandOutput.stderr);
    }
    logger.trace('Server install command stdout:', redactSensitiveOutput(commandOutput.stdout));

    const resultMap = parseServerScriptOutput(commandOutput.stdout, scriptId);
    if (!resultMap) {
        logger.error('Failed parsing server install script output', formatCommandOutputForLog(commandOutput.stdout, commandOutput.stderr));
        const isTransient = commandOutput.exitCode !== 127;
        throw new ServerInstallError(`Failed parsing install script output (wsl exitCode=${commandOutput.exitCode})`, isTransient);
    }

    const exitCode = parseInt(resultMap.exitCode, 10);
    if (exitCode !== 0) {
        const isTransient = resultMap.errorKind === 'transient';
        const message = `Couldn't install/start VS Code server in WSL distro "${distroName}" (exitCode=${exitCode}, errorKind=${resultMap.errorKind || 'unknown'})`;
        logger.error(message, formatCommandOutputForLog(commandOutput.stdout, commandOutput.stderr));
        throw new ServerInstallError(message, isTransient);
    }

    const listeningOn = /^\d+$/.test(resultMap.listeningOn) ? Number(resultMap.listeningOn) : NaN;
    if (!Number.isInteger(listeningOn) || listeningOn <= 0 || listeningOn > 65535) {
        throw new ServerInstallError(`Invalid listening port returned by WSL server: "${resultMap.listeningOn}"`, true);
    }

    if (!resultMap.connectionToken) {
        throw new ServerInstallError('Missing connection token from WSL server install output', true);
    }

    if (!resultMap.nodePath) {
        throw new ServerInstallError('Missing nodePath from WSL server install output', true);
    }

    const serverPid = parseInt(resultMap.serverPid, 10) || 0;

    logger.info(
        `WSL server ready on 127.0.0.1:${listeningOn} (pid=${serverPid}, node=${resultMap.nodePath}, arch=${resultMap.arch}, os=${resultMap.osReleaseId})`
    );

    return {
        exitCode,
        listeningOn,
        connectionToken: resultMap.connectionToken,
        nodePath: resultMap.nodePath,
        serverPid,
        logFile: resultMap.logFile,
        osReleaseId: resultMap.osReleaseId,
        arch: resultMap.arch,
    };
}

export async function stopCodeServer(wslManager: WSLManager, distroName: string, logger: Logger): Promise<void> {
    const scriptId = crypto.randomBytes(12).toString('hex');
    const vscodeServerConfig = await getVSCodeServerConfig();

    const { script, args, env } = buildStopScriptCommand({
        id: scriptId,
        commit: vscodeServerConfig.commit,
        serverApplicationName: vscodeServerConfig.serverApplicationName,
        serverDataFolderName: vscodeServerConfig.serverDataFolderName,
    });

    logger.info(`Stopping WSL server (commit=${vscodeServerConfig.commit})`);
    const resp = await wslManager.execScript(script, env, distroName, args);

    let commandOutput: { stdout: string; stderr: string; exitCode: number };
    try {
        commandOutput = await waitForWSLCommand(resp, STOP_TIMEOUT_MS, 'Server stop');
    } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error(message, formatCommandOutputForLog(resp.stdout, resp.stderr));
        throw err;
    }

    if (commandOutput.stderr) {
        logger.trace('Server stop command stderr:', commandOutput.stderr);
    }
    logger.trace('Server stop command stdout:', redactSensitiveOutput(commandOutput.stdout));

    const resultMap = parseServerScriptOutput(commandOutput.stdout, scriptId);
    if (!resultMap || parseInt(resultMap.exitCode, 10) !== 0) {
        const scriptExitCode = resultMap?.exitCode ?? String(commandOutput.exitCode);
        const message = `Failed stopping WSL server in "${distroName}" (exitCode=${scriptExitCode})`;
        logger.error(message, formatCommandOutputForLog(commandOutput.stdout, commandOutput.stderr));
        throw new Error(message);
    }

    logger.info(`WSL server stopped (stoppedPid=${resultMap.stoppedPid || 'none'})`);
}

function formatCommandOutputForLog(stdout: string, stderr: string): string {
    const parts: string[] = [];
    const redactedStdout = redactSensitiveOutput(stdout).trim();
    const trimmedStderr = stderr.trim();
    if (redactedStdout) {
        parts.push(`stdout:\n${redactedStdout}`);
    }
    if (trimmedStderr) {
        parts.push(`stderr:\n${trimmedStderr}`);
    }
    return parts.join('\n') || '(no output)';
}

function redactSensitiveOutput(output: string): string {
    return output.replace(/^(connectionToken==).*?(==)$/gm, '$1<redacted>$2');
}

async function waitForWSLCommand(
    resp: Pick<WSLCommandResult, 'stdout' | 'stderr' | 'exitPromise' | 'kill'>,
    timeoutMs: number,
    label: string
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    let timer: NodeJS.Timeout | undefined;
    try {
        const result = await Promise.race([
            resp.exitPromise,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                    resp.kill();
                    reject(new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s`));
                }, timeoutMs);
            })
        ]);
        return { stdout: resp.stdout, stderr: resp.stderr, exitCode: result.exitCode };
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
}

export function parseServerScriptOutput(str: string, scriptId: string): { [k: string]: string } | undefined {
    const startResultStr = `${scriptId}: start`;
    const endResultStr = `${scriptId}: end`;

    const startResultIdx = str.indexOf(startResultStr);
    if (startResultIdx < 0) {
        return undefined;
    }

    const endResultIdx = str.indexOf(endResultStr, startResultIdx + startResultStr.length);
    if (endResultIdx < 0) {
        return undefined;
    }

    const installResult = str.substring(startResultIdx + startResultStr.length, endResultIdx);

    const resultMap: { [k: string]: string } = {};
    const resultArr = installResult.split(/\r?\n/);
    for (const line of resultArr) {
        if (!line) {
            continue;
        }
        const sepIdx = line.indexOf('==');
        if (sepIdx <= 0) {
            continue;
        }
        const key = line.slice(0, sepIdx);
        const rest = line.slice(sepIdx + 2);
        const endValIdx = rest.lastIndexOf('==');
        resultMap[key] = endValIdx >= 0 ? rest.slice(0, endValIdx) : rest;
    }

    return resultMap;
}
