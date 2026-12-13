import test from 'node:test';
import assert from 'node:assert/strict';
import * as cp from 'child_process';
import { EventEmitter } from 'events';
import * as net from 'net';
import { PassThrough } from 'stream';
import { createWSLBridgeConnection } from '../wsl/wslBridge';

const noopLogger = {
    trace: () => { },
    info: () => { },
    warn: () => { },
    error: () => { },
};

function spawnLocalBridge(args: string[]): cp.ChildProcess {
    // args shape: ['--distribution', distroName, '--exec', nodePath, '-e', BRIDGE_BOOTSTRAP, String(port), bridgeScriptBase64]
    assert.equal(args[2], '--exec');
    return cp.spawn(process.execPath, args.slice(4), {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
    });
}

function createFakeBridgeProcess(stdinOptions?: { highWaterMark?: number }) {
    const proc = new EventEmitter() as cp.ChildProcess & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        killCalled: boolean;
    };
    proc.stdin = new PassThrough(stdinOptions);
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    (proc as { exitCode: number | null }).exitCode = null;
    (proc as { signalCode: NodeJS.Signals | null }).signalCode = null;
    (proc as { killed: boolean }).killed = false;
    proc.killCalled = false;
    proc.kill = (() => {
        proc.killCalled = true;
        (proc as { killed: boolean }).killed = true;
        return true;
    }) as cp.ChildProcess['kill'];
    return proc;
}

test('createWSLBridgeConnection relays bidirectional binary traffic and closes cleanly on end()', async () => {
    const server = net.createServer((socket) => {
        socket.on('data', (chunk) => {
            socket.write(chunk);
        });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as net.AddressInfo;

    try {
        const conn = await createWSLBridgeConnection('Ubuntu', process.execPath, address.port, noopLogger, spawnLocalBridge);

        const received: Buffer[] = [];
        const events: string[] = [];

        conn.onDidReceiveMessage((data) => {
            received.push(Buffer.from(data));
        });
        conn.onDidEnd(() => {
            events.push('end');
        });
        const closePromise = new Promise<Error | undefined>((resolve) => {
            conn.onDidClose((err) => {
                events.push('close');
                resolve(err);
            });
        });

        const payload1 = Buffer.from([0x00, 0x01, 0x02, 0xff, 0x41, 0x42]);
        const payload2 = Buffer.from('hello-wsl-bridge', 'utf8');
        conn.send(payload1);
        conn.send(payload2);

        await new Promise<void>((resolve, reject) => {
            const deadline = setTimeout(() => reject(new Error('Timed out waiting for echoed bytes')), 3000);
            const check = () => {
                const total = Buffer.concat(received);
                if (total.length >= payload1.length + payload2.length) {
                    clearTimeout(deadline);
                    assert.deepEqual(total, Buffer.concat([payload1, payload2]));
                    resolve();
                } else {
                    setTimeout(check, 20);
                }
            };
            check();
        });

        conn.end();
        const closedError = await closePromise;

        assert.equal(closedError, undefined);
        assert.deepEqual(events, ['end', 'close']);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

test('createWSLBridgeConnection rejects when target port refuses connections', async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));

    await assert.rejects(
        () => createWSLBridgeConnection('Ubuntu', process.execPath, port, noopLogger, spawnLocalBridge),
        /WSL bridge exited before READY/
    );
});

test('remote-initiated clean disconnect fires onDidEnd before onDidClose(undefined)', async () => {
    const serverPayload = Buffer.from('final-bytes-before-eof', 'utf8');
    const server = net.createServer((socket) => {
        socket.once('data', () => {
            socket.end(serverPayload);
        });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;

    try {
        const conn = await createWSLBridgeConnection('Ubuntu', process.execPath, port, noopLogger, spawnLocalBridge);
        const received: Buffer[] = [];
        const events: string[] = [];

        conn.onDidReceiveMessage((data) => {
            received.push(Buffer.from(data));
        });
        conn.onDidEnd(() => {
            events.push('end');
        });
        const closePromise = new Promise<Error | undefined>((resolve) => {
            conn.onDidClose((err) => {
                events.push('close');
                resolve(err);
            });
        });

        conn.send(Buffer.from('go', 'utf8'));
        const closedError = await closePromise;

        assert.deepEqual(Buffer.concat(received), serverPayload);
        assert.equal(closedError, undefined);
        assert.deepEqual(events, ['end', 'close']);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

test('abnormal bridge kill fires onDidClose(Error) and does not fire onDidEnd', async () => {
    const server = net.createServer((socket) => {
        socket.on('error', () => { });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;

    let bridgeProc: cp.ChildProcess | undefined;
    try {
        const conn = await createWSLBridgeConnection('Ubuntu', process.execPath, port, noopLogger, (args) => {
            bridgeProc = spawnLocalBridge(args);
            return bridgeProc;
        });

        let endCount = 0;
        conn.onDidEnd(() => {
            endCount++;
        });
        const closePromise = new Promise<Error | undefined>((resolve) => {
            conn.onDidClose(resolve);
        });

        bridgeProc!.kill();
        const closedError = await closePromise;

        assert.ok(closedError instanceof Error);
        assert.match(closedError.message, /WSL bridge exited unexpectedly/);
        assert.equal(endCount, 0);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

test('startup spawn and stream failures reject cleanly without uncaught EventEmitter errors', async () => {
    // Real spawn ENOENT failure
    await assert.rejects(
        () => createWSLBridgeConnection('Ubuntu', process.execPath, 12345, noopLogger, () => {
            return cp.spawn('__nonexistent_wsl_bridge_binary__', [], {
                windowsHide: true,
                stdio: ['pipe', 'pipe', 'pipe'],
            });
        }),
        /Failed spawning WSL bridge process/
    );

    // Stream error before READY followed by teardown error events during kill()
    const proc = createFakeBridgeProcess();
    proc.kill = (() => {
        proc.killCalled = true;
        (proc as { killed: boolean }).killed = true;
        proc.emit('error', new Error('late-proc-error'));
        proc.stdin.emit('error', new Error('late-stdin-epipe'));
        return true;
    }) as cp.ChildProcess['kill'];

    const connPromise = createWSLBridgeConnection('Ubuntu', process.execPath, 12345, noopLogger, () => proc);
    proc.stdin.emit('error', new Error('early-stdin-error'));

    await assert.rejects(connPromise, /WSL bridge stream error before READY: early-stdin-error/);
    assert.equal(proc.killCalled, true);
    assert.equal(proc.stdin.destroyed, true);
    assert.equal(proc.stdout.destroyed, true);
    assert.equal(proc.stderr.destroyed, true);
});

test('drain() resolves immediately without backpressure and waits for drain under backpressure', async () => {
    const proc = createFakeBridgeProcess({ highWaterMark: 1 });
    const connPromise = createWSLBridgeConnection('Ubuntu', process.execPath, 12345, noopLogger, () => proc);
    proc.stderr.write('READY\n');
    const conn = await connPromise;

    // No backpressure: resolves immediately
    await conn.drain!();

    // Trigger backpressure on stdin
    conn.send(Buffer.alloc(32, 0x41));
    assert.equal(proc.stdin.writableNeedDrain, true);

    let drained = false;
    const drainPromise = conn.drain!().then(() => {
        drained = true;
    });

    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(drained, false);

    // Resume stdin to flush buffered bytes and emit 'drain'
    proc.stdin.resume();
    await drainPromise;
    assert.equal(drained, true);
    assert.equal(proc.stdin.listenerCount('drain'), 0);

    // Clean up
    (proc as { exitCode: number | null }).exitCode = 0;
    proc.emit('close', 0, null);
});
