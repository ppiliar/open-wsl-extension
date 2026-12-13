import './vscodeMock';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';

import { Logger } from '../common/logger';
import { loadScript } from '../scripts';
import {
    buildInstallScriptCommand,
    buildStopScriptCommand,
    installCodeServer,
    parseServerScriptOutput,
    resolveDownloadUrlTemplate,
    ServerInstallError,
    stopCodeServer,
} from '../serverSetup';
import { buildExecScriptInvocation, decodeWSLOutput, WSLCommandResult, WSLManager } from '../wsl/wslManager';

test('parseServerScriptOutput parses markers and ignores surrounding noise', () => {
    const id = 'abc123';
    const raw = [
        'noisy banner line',
        `${id}: start`,
        'exitCode==0==',
        'errorKind====',
        'listeningOn==41235==',
        'connectionToken==tok-val==',
        'nodePath==/home/user/.vscodium-server/bin/c1/node==',
        'serverPid==9876==',
        `${id}: end`,
        'trailing line',
    ].join('\n');

    const parsed = parseServerScriptOutput(raw, id);
    assert.ok(parsed);
    assert.equal(parsed.exitCode, '0');
    assert.equal(parsed.errorKind, '');
    assert.equal(parsed.listeningOn, '41235');
    assert.equal(parsed.connectionToken, 'tok-val');
    assert.equal(parsed.nodePath, '/home/user/.vscodium-server/bin/c1/node');
    assert.equal(parsed.serverPid, '9876');
});

test('parseServerScriptOutput returns undefined when markers are missing', () => {
    assert.equal(parseServerScriptOutput('no markers here', 'id1'), undefined);
    assert.equal(parseServerScriptOutput('id1: start\nexitCode==0==', 'id1'), undefined);
});

test('buildInstallScriptCommand loads scripts and maps env variables cleanly', () => {
    const { script, args, env } = buildInstallScriptCommand({
        id: 'test-id',
        quality: 'stable',
        commit: 'deadbeef',
        version: '1.90.0',
        release: '24150',
        serverApplicationName: 'codium-server',
        serverDataFolderName: '.vscodium-server',
        serverDownloadUrlTemplate: 'https://example.com/${version}/${commit}.tar.gz',
        connectionToken: 'fixed-token',
    });

    assert.deepEqual(args, ['install']);

    assert.equal(env.SCRIPT_ID, 'test-id');
    assert.equal(env.DISTRO_COMMIT, 'deadbeef');
    assert.equal(env.DISTRO_VERSION, '1.90.0');
    assert.equal(env.SERVER_APP_NAME, 'codium-server');
    assert.equal(env.SERVER_DATA_FOLDER_NAME, '.vscodium-server');
    assert.equal(env.SERVER_DOWNLOAD_URL_TEMPLATE, 'https://example.com/${version}/${commit}.tar.gz');
    assert.equal(env.SERVER_CONNECTION_TOKEN, 'fixed-token');
    assert.ok(script.length > 0);
    assert.match(script, /\$\{SCRIPT_ID\}: start/);
    assert.match(script, /\$\{SCRIPT_ID\}: end/);
    assert.doesNotMatch(script, /\r\n/);
});

test('buildStopScriptCommand loads server script with stop subcommand and process-group cleanup', () => {
    const { script, args, env } = buildStopScriptCommand({
        id: 'stop-id',
        commit: 'deadbeef',
        serverApplicationName: 'codium-server',
        serverDataFolderName: '.vscodium-server',
    });

    assert.deepEqual(args, ['stop']);

    assert.equal(env.SCRIPT_ID, 'stop-id');
    assert.equal(env.DISTRO_COMMIT, 'deadbeef');
    assert.equal(env.SERVER_APP_NAME, 'codium-server');
    assert.equal(env.SERVER_DATA_FOLDER_NAME, '.vscodium-server');
    assert.match(script, /\$\{SCRIPT_ID\}: start/);
    assert.match(script, /\$\{SCRIPT_ID\}: end/);
    assert.doesNotMatch(script, /\r\n/);
});

test('ServerInstallError preserves transient flag and defaults to false', () => {
    const perm = new ServerInstallError('permanent failure');
    assert.equal(perm.transient, false);
    assert.equal(perm.message, 'permanent failure');

    const trans = new ServerInstallError('transient failure', true);
    assert.equal(trans.transient, true);
    assert.equal(trans.message, 'transient failure');
});

test('resolveDownloadUrlTemplate handles setting, product.json, VSCodium default, and non-VSCodium error', () => {
    const baseConfig = {
        version: '1.90.0',
        commit: 'deadbeef',
        quality: 'stable',
        serverApplicationName: 'code-server',
        serverDataFolderName: '.code-server',
    };

    assert.equal(
        resolveDownloadUrlTemplate('https://custom/${commit}.tar.gz', {
            ...baseConfig,
            serverDownloadUrlTemplate: 'https://product/${commit}.tar.gz',
            release: '24150',
        }),
        'https://custom/${commit}.tar.gz'
    );

    assert.equal(
        resolveDownloadUrlTemplate(undefined, {
            ...baseConfig,
            serverDownloadUrlTemplate: 'https://product/${commit}.tar.gz',
            release: '24150',
        }),
        'https://product/${commit}.tar.gz'
    );

    assert.match(
        resolveDownloadUrlTemplate(undefined, {
            ...baseConfig,
            release: '24150',
        }),
        /VSCodium\/vscodium\/releases\/download/
    );

    assert.throws(
        () => resolveDownloadUrlTemplate(undefined, baseConfig),
        (err: unknown) => err instanceof ServerInstallError && err.transient === false
    );
});

test('buildExecScriptInvocation passes SERVER_CONNECTION_TOKEN via WSLENV instead of env argv', () => {
    const { wslArgs, env } = buildExecScriptInvocation(
        'Ubuntu',
        {
            SCRIPT_ID: 'id1',
            SERVER_CONNECTION_TOKEN: 'secret-token-123',
        },
        ['install'],
        { PATH: '/usr/bin', WslEnv: 'FOO/p:SERVER_CONNECTION_TOKEN/w:BAR' }
    );

    assert.deepEqual(wslArgs, ['--distribution', 'Ubuntu', '--exec', 'env', 'SCRIPT_ID=id1', 'bash', '-s', '--', 'install']);
    assert.equal(env.SERVER_CONNECTION_TOKEN, 'secret-token-123');
    assert.equal(env.WSLENV, 'FOO/p:BAR:SERVER_CONNECTION_TOKEN/u');
    assert.equal('WslEnv' in env, false);
});

test('decodeWSLOutput handles UTF-16LE and UTF-8 outputs with or without BOM', () => {
    const sample = '  NAME      STATE           VERSION\r\n* Ubuntu    Running         2\r\n';
    assert.equal(decodeWSLOutput(Buffer.from(sample, 'utf16le')), sample);
    assert.equal(decodeWSLOutput(Buffer.from('\uFEFF' + sample, 'utf16le')), sample);
    assert.equal(decodeWSLOutput(Buffer.from(sample, 'utf8')), sample);
    assert.equal(decodeWSLOutput(Buffer.from('\uFEFF' + sample, 'utf8')), sample);
    assert.equal(decodeWSLOutput(Buffer.alloc(0)), '');
});

function createRecordingLogger(): { logger: Logger; errors: Array<{ message: string; data: unknown }> } {
    const errors: Array<{ message: string; data: unknown }> = [];
    const logger: Logger = {
        trace: () => { },
        info: () => { },
        warn: () => { },
        error: (message: string, data?: unknown) => {
            errors.push({ message, data });
        },
    };
    return { logger, errors };
}

function createStubWSLManager(
    buildOutput: (env: Record<string, string>) => { stdout: string; stderr: string; exitCode: number }
): WSLManager {
    return {
        async execScript(_script: string, env: Record<string, string>): Promise<WSLCommandResult> {
            const output = buildOutput(env);
            return {
                stdout: output.stdout,
                stderr: output.stderr,
                kill: () => { },
                exitPromise: Promise.resolve({ exitCode: output.exitCode }),
            };
        },
    } as unknown as WSLManager;
}

let tmpAppRoot = '';

before(async () => {
    tmpAppRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vscode-wsl-test-'));
    await fs.promises.writeFile(
        path.join(tmpAppRoot, 'product.json'),
        JSON.stringify({
            commit: 'deadbeef',
            quality: 'stable',
            release: '24150',
            serverApplicationName: 'codium-server',
            serverDataFolderName: '.vscodium-server',
        }),
        'utf8'
    );
    (vscode.env as { appRoot: string }).appRoot = tmpAppRoot;
});

after(async () => {
    if (tmpAppRoot) {
        await fs.promises.rm(tmpAppRoot, { recursive: true, force: true });
    }
});

test('stopCodeServer reports script exitCode and logs stderr on failure', async () => {
    const { logger, errors } = createRecordingLogger();
    const wslManager = createStubWSLManager((env) => ({
        stdout: `${env.SCRIPT_ID}: start\nexitCode==2==\nstoppedPid====\n${env.SCRIPT_ID}: end\n`,
        stderr: 'Error acquiring server lockfile',
        exitCode: 0,
    }));

    await assert.rejects(
        () => stopCodeServer(wslManager, 'Ubuntu', logger),
        (err: unknown) => err instanceof Error && err.message.includes('exitCode=2')
    );
    assert.equal(errors.length, 1);
    assert.match(String(errors[0].data), /Error acquiring server lockfile/);
});

test('installCodeServer treats wsl exitCode 127 without markers as permanent and logs stderr', async () => {
    const { logger, errors } = createRecordingLogger();
    const wslManager = createStubWSLManager(() => ({
        stdout: '',
        stderr: 'exec: bash: not found',
        exitCode: 127,
    }));

    await assert.rejects(
        () => installCodeServer(wslManager, 'Alpine', undefined, logger),
        (err: unknown) => err instanceof ServerInstallError && err.transient === false && err.message.includes('exitCode=127')
    );
    assert.equal(errors.length, 1);
    assert.match(String(errors[0].data), /exec: bash: not found/);
});

test('installCodeServer treats missing markers with non-127 exitCode as transient and logs stderr on script errors', async () => {
    const missingMarkersLogger = createRecordingLogger();
    const missingMarkersWsl = createStubWSLManager(() => ({
        stdout: 'some unexpected output',
        stderr: 'unexpected failure',
        exitCode: 1,
    }));

    await assert.rejects(
        () => installCodeServer(missingMarkersWsl, 'Ubuntu', undefined, missingMarkersLogger.logger),
        (err: unknown) => err instanceof ServerInstallError && err.transient === true
    );
    assert.match(String(missingMarkersLogger.errors[0].data), /unexpected failure/);

    const scriptFailLogger = createRecordingLogger();
    const scriptFailWsl = createStubWSLManager((env) => ({
        stdout: `${env.SCRIPT_ID}: start\nexitCode==2==\nerrorKind==transient==\n${env.SCRIPT_ID}: end\n`,
        stderr: 'curl: (22) The requested URL returned error: 503',
        exitCode: 0,
    }));

    await assert.rejects(
        () => installCodeServer(scriptFailWsl, 'Ubuntu', undefined, scriptFailLogger.logger),
        (err: unknown) => err instanceof ServerInstallError && err.transient === true
    );
    assert.match(String(scriptFailLogger.errors[0].data), /503/);
});

test('installCodeServer rejects invalid or out-of-range listening ports', async () => {
    for (const badPort of ['99999', '1234abc']) {
        const { logger } = createRecordingLogger();
        const wslManager = createStubWSLManager((env) => ({
            stdout: [
                `${env.SCRIPT_ID}: start`,
                'exitCode==0==',
                `listeningOn==${badPort}==`,
                'connectionToken==tok==',
                'nodePath==/home/u/.vscodium-server/bin/c/node==',
                `${env.SCRIPT_ID}: end`,
            ].join('\n'),
            stderr: '',
            exitCode: 0,
        }));

        await assert.rejects(
            () => installCodeServer(wslManager, 'Ubuntu', undefined, logger),
            (err: unknown) => err instanceof ServerInstallError && err.transient === true && err.message.includes(badPort)
        );
    }
});

test('stopCodeServer logs stderr when waiting on WSL command fails', async () => {
    const { logger, errors } = createRecordingLogger();
    const wslManager = {
        async execScript(): Promise<WSLCommandResult> {
            return {
                stdout: '',
                stderr: 'flock wait interrupted',
                kill: () => { },
                exitPromise: Promise.reject(new Error('Server stop timed out after 30s')),
            };
        },
    } as unknown as WSLManager;

    await assert.rejects(
        () => stopCodeServer(wslManager, 'Ubuntu', logger),
        (err: unknown) => err instanceof Error && err.message.includes('timed out')
    );
    assert.equal(errors.length, 1);
    assert.match(String(errors[0].data), /flock wait interrupted/);
});

function extractProbeScript(): string {
    const script = loadScript('server.sh');
    const match = script.match(/probe_server_port\(\)\s*\{[\s\S]*?"\$SERVER_NODE" -e '([\s\S]*?)' "\$port" >\/dev\/null 2>&1/);
    assert.ok(match, 'Expected probe_server_port JS snippet in scripts/server.sh');
    return match[1];
}

function runProbeSnippet(probeCode: string, port: number): Promise<number> {
    return new Promise((resolve, reject) => {
        const child = cp.spawn(process.execPath, ['-e', probeCode, String(port)], {
            stdio: 'ignore',
        });
        child.on('error', reject);
        child.on('close', (code) => resolve(code ?? 1));
    });
}

test('probe_server_port succeeds on listening TCP port and fails on refused port', async () => {
    const probeCode = extractProbeScript();

    const server = net.createServer((socket) => {
        socket.on('error', () => { });
        socket.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    try {
        assert.equal(await runProbeSnippet(probeCode, port), 0);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    assert.equal(await runProbeSnippet(probeCode, port), 1);
});
