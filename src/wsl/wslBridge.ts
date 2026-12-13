import * as cp from 'child_process';
import type * as vscode from 'vscode';
import { EventEmitter } from '../common/event';
import { Logger } from '../common/logger';
import { loadScript } from '../scripts';

export const BRIDGE_BOOTSTRAP = `new Function('require',Buffer.from(process.argv[2],'base64').toString('utf8'))(require)`;

const BRIDGE_READY_TIMEOUT_MS = 10_000;
const BRIDGE_KILL_GRACE_MS = 500;

export type BridgeSpawnFn = (args: string[]) => cp.ChildProcess;

function terminateBridgeProcess(proc: cp.ChildProcess): void {
    proc.stdin?.destroy();
    proc.stdout?.destroy();
    proc.stderr?.destroy();
    if (proc.exitCode === null && proc.signalCode === null && !proc.killed) {
        proc.kill();
    }
}

class WSLBridgeConnection implements vscode.ManagedMessagePassing {
    private readonly _onDidReceiveMessage = new EventEmitter<Uint8Array>();
    private readonly _onDidClose = new EventEmitter<Error | undefined>();
    private readonly _onDidEnd = new EventEmitter<void>();

    private hasMessageListener = false;
    private readonly pendingMessages: Uint8Array[] = [];
    private endedByClient = false;
    private closed = false;
    private killTimer: NodeJS.Timeout | undefined;

    public readonly onDidReceiveMessage: vscode.Event<Uint8Array> = ((listener: (e: Uint8Array) => any, thisArgs?: any, disposables?: vscode.Disposable[]) => {
        this.hasMessageListener = true;
        const disposable = this._onDidReceiveMessage.event(listener, thisArgs, disposables);
        if (this.pendingMessages.length > 0) {
            const queued = this.pendingMessages.splice(0, this.pendingMessages.length);
            for (const chunk of queued) {
                this._onDidReceiveMessage.fire(chunk);
            }
        }
        return disposable;
    }) as vscode.Event<Uint8Array>;

    public readonly onDidClose: vscode.Event<Error | undefined> = this._onDidClose.event as vscode.Event<Error | undefined>;
    public readonly onDidEnd: vscode.Event<void> = this._onDidEnd.event as vscode.Event<void>;

    constructor(
        private readonly proc: cp.ChildProcess,
        private readonly port: number,
        private readonly logger: Logger
    ) {
        this.proc.stdin?.on('error', (err: Error) => {
            this.logger.trace(`WSL bridge stdin error (port=${this.port}): ${err.message}`);
            this.finalize(this.endedByClient ? undefined : err);
        });

        this.proc.stdout?.on('error', (err: Error) => {
            this.logger.trace(`WSL bridge stdout error (port=${this.port}): ${err.message}`);
            this.finalize(this.endedByClient ? undefined : err);
        });

        this.proc.stderr?.on('error', (err: Error) => {
            this.logger.trace(`WSL bridge stderr error (port=${this.port}): ${err.message}`);
        });

        this.proc.stderr?.on('data', (chunk: Buffer) => {
            const trimmed = chunk.toString('utf8').trim();
            if (trimmed) {
                this.logger.trace(`WSL bridge stderr: ${trimmed}`);
            }
        });

        this.proc.stdout?.on('data', (chunk: Buffer) => {
            if (this.closed) {
                return;
            }
            const data = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
            if (this.hasMessageListener) {
                this._onDidReceiveMessage.fire(data);
            } else {
                this.pendingMessages.push(data);
            }
        });

        this.proc.on('error', (err: Error) => {
            this.logger.error(`WSL bridge process error (port=${this.port})`, err);
            this.finalize(this.endedByClient ? undefined : err);
        });

        this.proc.on('close', (code, signal) => {
            if (this.endedByClient || code === 0) {
                this.logger.trace(`WSL bridge closed cleanly (port=${this.port}, code=${code}, signal=${signal ?? 'none'})`);
                this.finalize(undefined);
            } else {
                const err = new Error(`WSL bridge exited unexpectedly (code=${code}, signal=${signal ?? 'none'})`);
                this.logger.warn(err.message);
                this.finalize(err);
            }
        });
    }

    public send(data: Uint8Array): void {
        if (this.closed || !this.proc.stdin || this.proc.stdin.destroyed || !this.proc.stdin.writable) {
            return;
        }
        this.proc.stdin.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    }

    public drain(): Promise<void> {
        const stdin = this.proc.stdin;
        if (this.closed || !stdin || stdin.destroyed || !stdin.writableNeedDrain) {
            return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
            const onDone = () => {
                stdin.off('drain', onDone);
                stdin.off('close', onDone);
                stdin.off('error', onDone);
                resolve();
            };
            stdin.on('drain', onDone);
            stdin.on('close', onDone);
            stdin.on('error', onDone);
        });
    }

    public end(): void {
        if (this.closed || this.endedByClient) {
            return;
        }
        this.endedByClient = true;
        this.logger.trace(`Ending WSL bridge connection (port=${this.port})`);

        if (this.proc.stdin && !this.proc.stdin.destroyed) {
            this.proc.stdin.end();
        }

        this.killTimer = setTimeout(() => {
            if (!this.closed && !this.proc.killed) {
                this.proc.kill();
            }
        }, BRIDGE_KILL_GRACE_MS);
    }

    private finalize(error: Error | undefined): void {
        if (this.closed) {
            return;
        }
        this.closed = true;
        this.pendingMessages.length = 0;

        if (this.killTimer) {
            clearTimeout(this.killTimer);
            this.killTimer = undefined;
        }

        terminateBridgeProcess(this.proc);

        if (!error) {
            this._onDidEnd.fire();
        }
        this._onDidClose.fire(error);
        this._onDidReceiveMessage.dispose();
        this._onDidClose.dispose();
        this._onDidEnd.dispose();
    }
}

export function createWSLBridgeConnection(
    distroName: string,
    nodePath: string,
    port: number,
    logger: Logger,
    spawnFn: BridgeSpawnFn
): Promise<vscode.ManagedMessagePassing> {
    const bridgeScriptBase64 = Buffer.from(loadScript('wsl-bridge.js'), 'utf8').toString('base64');
    const args = ['--distribution', distroName, '--exec', nodePath, '-e', BRIDGE_BOOTSTRAP, String(port), bridgeScriptBase64];
    logger.trace(`Spawning WSL bridge: wsl.exe --distribution ${distroName} --exec ${nodePath} -e <bootstrap> ${port} <wsl-bridge.js>`);
    const proc = spawnFn(args);

    logger.info(`Opening WSL stdio bridge to 127.0.0.1:${port}`);

    return new Promise<vscode.ManagedMessagePassing>((resolve, reject) => {
        let settled = false;
        let stderrBuffer = '';

        const onStreamError = (err: Error) => {
            if (!settled) {
                failStartup(new Error(`WSL bridge stream error before READY: ${err.message}`));
            }
        };

        const onStartupError = (err: Error) => {
            if (!settled) {
                failStartup(new Error(`Failed spawning WSL bridge process: ${err.message}`));
            }
        };

        const cleanupStartupListeners = () => {
            clearTimeout(readyTimer);
            proc.stderr?.off('data', onStderrData);
            proc.stdin?.off('error', onStreamError);
            proc.stdout?.off('error', onStreamError);
            proc.stderr?.off('error', onStreamError);
            proc.off('error', onStartupError);
            proc.off('close', onStartupExit);
        };

        const failStartup = (err: Error) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(readyTimer);
            proc.stderr?.off('data', onStderrData);
            proc.off('close', onStartupExit);
            terminateBridgeProcess(proc);
            reject(err);
        };

        const readyTimer = setTimeout(() => {
            const detail = stderrBuffer.trim();
            failStartup(new Error(`Timed out waiting for WSL bridge handshake (port=${port})${detail ? `: ${detail}` : ''}`));
        }, BRIDGE_READY_TIMEOUT_MS);

        const onStderrData = (chunk: Buffer) => {
            stderrBuffer += chunk.toString('utf8');
            const match = /(^|\n)READY\n/.exec(stderrBuffer);
            if (!match) {
                return;
            }

            settled = true;
            cleanupStartupListeners();

            const remainder = stderrBuffer.slice(match.index + match[0].length).trim();
            if (remainder) {
                logger.trace(`WSL bridge stderr: ${remainder}`);
            }

            logger.info(`WSL stdio bridge connected (port=${port})`);
            resolve(new WSLBridgeConnection(proc, port, logger));
        };

        const onStartupExit = (code: number | null, signal: NodeJS.Signals | null) => {
            const detail = stderrBuffer.trim();
            failStartup(new Error(`WSL bridge exited before READY (code=${code}, signal=${signal ?? 'none'})${detail ? `: ${detail}` : ''}`));
        };

        proc.stderr?.on('data', onStderrData);
        proc.stdin?.on('error', onStreamError);
        proc.stdout?.on('error', onStreamError);
        proc.stderr?.on('error', onStreamError);
        proc.on('error', onStartupError);
        proc.on('close', onStartupExit);
    });
}
