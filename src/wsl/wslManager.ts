import * as cp from 'child_process';
import { Logger } from '../common/logger';

const wslBinary = 'wsl.exe';

const WSL_TOKEN_ENV_VAR = 'SERVER_CONNECTION_TOKEN';

export function decodeWSLOutput(buf: Buffer): string {
    return buf.toString(buf.includes(0) ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '');
}

export function buildExecScriptInvocation(
    distro: string,
    envVars: Record<string, string>,
    args: string[] = [],
    baseEnv: NodeJS.ProcessEnv = process.env
): { wslArgs: string[]; env: NodeJS.ProcessEnv } {
    const spawnEnv: NodeJS.ProcessEnv = { ...baseEnv };
    const envArgs = Object.entries(envVars)
        .filter(([key]) => key !== WSL_TOKEN_ENV_VAR)
        .map(([key, value]) => `${key}=${value}`);

    const token = envVars[WSL_TOKEN_ENV_VAR];
    if (token) {
        const wslEnvKeys = Object.keys(spawnEnv).filter(k => k.toUpperCase() === 'WSLENV');
        const wslEnvEntries = wslEnvKeys
            .flatMap(k => (spawnEnv[k] ?? '').split(':'))
            .filter(entry => entry && entry !== WSL_TOKEN_ENV_VAR && !entry.startsWith(`${WSL_TOKEN_ENV_VAR}/`));
        for (const k of wslEnvKeys) {
            delete spawnEnv[k];
        }
        spawnEnv.WSLENV = [...wslEnvEntries, `${WSL_TOKEN_ENV_VAR}/u`].join(':');
        spawnEnv[WSL_TOKEN_ENV_VAR] = token;
    }

    const bashArgs = args.length > 0 ? ['bash', '-s', '--', ...args] : ['bash', '-s'];
    const wslArgs = envArgs.length > 0
        ? ['--distribution', distro, '--exec', 'env', ...envArgs, ...bashArgs]
        : ['--distribution', distro, '--exec', ...bashArgs];

    return { wslArgs, env: spawnEnv };
}

export interface WSLCommandResult {
    readonly stdout: string;
    readonly stderr: string;
    kill(): void;
    readonly exitPromise: Promise<{ exitCode: number }>;
}

export interface WSLDistro {
    isDefault: boolean;
    name: string;
    state: string;
    version: string;
}

export interface WSLOnlineDistro {
    name: string;
    friendlyName: string;
}

export class WSLManager {
    constructor(private readonly logger: Logger) {
    }

    async listDistros() {
        const stdout = await this._execWSL('listDistros', ['--list', '--verbose']);

        const regex = /(?<default>\*|\s)\s+(?<name>[\w\.-]+)\s+(?<state>[\w]+)\s+(?<version>\d)/;
        const distros: WSLDistro[] = [];
        for (const line of stdout.split(/\r?\n/)) {
            const matches = line.match(regex);
            if (matches && matches.groups) {
                distros.push({
                    isDefault: matches.groups.default === '*',
                    name: matches.groups.name,
                    state: matches.groups.state,
                    version: matches.groups.version,
                });
            }
        }

        return distros;
    }

    async listOnlineDistros() {
        const stdout = await this._execWSL('listOnlineDistros', ['--list', '--online']);

        let lines = stdout.split(/\r?\n/);
        const idx = lines.findIndex(l => /\s*NAME\s+FRIENDLY NAME\s*/.test(l));
        if (idx < 0) {
            return [];
        }
        lines = lines.slice(idx + 1);

        const regex = /(?<name>[\w\.-]+)\s+(?<friendlyName>\w.+\w)/;
        const distros: WSLOnlineDistro[] = [];
        for (const line of lines) {
            const matches = line.match(regex);
            if (matches && matches.groups) {
                distros.push({
                    name: matches.groups.name,
                    friendlyName: matches.groups.friendlyName,
                });
            }
        }

        return distros;
    }

    async setDefaultDistro(distroName: string) {
        await this._execWSL('setDefaultDistro', ['--set-default', distroName]);
    }

    async deleteDistro(distroName: string) {
        await this._execWSL('deleteDistro', ['--unregister', distroName]);
    }

    async execScript(script: string, envVars: Record<string, string>, distro: string, args: string[] = []): Promise<WSLCommandResult> {
        const { wslArgs, env } = buildExecScriptInvocation(distro, envVars, args);
        return this._runWSLCommand(
            wslArgs,
            'utf8',
            {
                stdinData: script.replace(/\r\n/g, '\n'),
                env,
            }
        );
    }

    spawnRaw(args: string[]): cp.ChildProcess {
        return cp.spawn(wslBinary, args, {
            windowsHide: true,
            windowsVerbatimArguments: false,
            stdio: ['pipe', 'pipe', 'pipe'],
        });
    }

    private async _execWSL(label: string, args: string[]): Promise<string> {
        const resp = this._runWSLCommand(args, 'auto');
        const { exitCode } = await resp.exitPromise;
        const { stdout, stderr } = resp;
        if (exitCode) {
            this.logger.trace(`Command wsl ${label} exited with code ${exitCode}`, stdout + '\n\n' + stderr);
            throw new Error(`Command wsl ${label} exited with code ${exitCode}`);
        }
        return stdout;
    }
    private _runWSLCommand(
        args: string[],
        encoding: 'utf8' | 'auto',
        options?: { stdinData?: string; env?: NodeJS.ProcessEnv }
    ): WSLCommandResult {
        this.logger.trace(`Running WSL command: ${wslBinary} ${args.join(' ')}`);

        const cmd = cp.spawn(wslBinary, args, {
            windowsHide: true,
            windowsVerbatimArguments: false,
            env: options?.env,
        });

        if (options?.stdinData !== undefined && cmd.stdin) {
            cmd.stdin.on('error', (err) => {
                this.logger.trace(`WSL stdin error: ${err.message}`);
            });
            cmd.stdin.end(options.stdinData, 'utf8');
        }

        const stdoutData: Buffer[] = [];
        const stderrData: Buffer[] = [];
        cmd.stdout.on('error', (err) => {
            this.logger.trace(`WSL stdout error: ${err.message}`);
        });
        cmd.stderr.on('error', (err) => {
            this.logger.trace(`WSL stderr error: ${err.message}`);
        });
        cmd.stdout.on('data', (data: Buffer) => {
            stdoutData.push(data);
        });
        cmd.stderr.on('data', (data: Buffer) => {
            stderrData.push(data);
        });

        const exitPromise = new Promise<{ exitCode: number }>((resolve, reject) => {
            cmd.on('error', (err) => {
                this.logger.error(`Error running WSL command: ${wslBinary} ${args.join(' ')}`, err);
                reject(err);
            });
            cmd.on('close', (code, signal) => {
                resolve({ exitCode: code ?? (signal ? 1 : 0) });
            });
        });

        return {
            get stdout() {
                const buf = Buffer.concat(stdoutData);
                return encoding === 'auto' ? decodeWSLOutput(buf) : buf.toString(encoding);
            },
            get stderr() {
                const buf = Buffer.concat(stderrData);
                return encoding === 'auto' ? decodeWSLOutput(buf) : buf.toString(encoding);
            },
            kill() {
                if (!cmd.killed) {
                    cmd.kill();
                }
            },
            exitPromise
        };
    }
}
