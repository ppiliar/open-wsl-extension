import Module from 'module';

const vscodeStub = {
    version: '1.90.0',
    env: { appRoot: '' },
    workspace: {
        getConfiguration: () => ({ get: (_k: string, d?: any) => d }),
        onDidChangeConfiguration: () => ({ dispose: () => { } }),
    },
    window: {
        createOutputChannel: () => ({
            trace: () => { },
            info: () => { },
            warn: () => { },
            error: () => { },
            appendLine: () => { },
            show: () => { },
            dispose: () => { },
        }),
    },
};

export function installVscodeMock(): void {
    const mod = Module as unknown as {
        _load: (request: string, parent: unknown, isMain: boolean) => unknown;
        __vscodeMockInstalled?: boolean;
    };
    if (mod.__vscodeMockInstalled) {
        return;
    }
    const origLoad = mod._load;
    mod._load = function (request: string, parent: unknown, isMain: boolean) {
        if (request === 'vscode') {
            return vscodeStub;
        }
        return origLoad.call(this, request, parent, isMain);
    };
    mod.__vscodeMockInstalled = true;
}

installVscodeMock();
