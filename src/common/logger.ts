import * as vscode from 'vscode';

export interface Logger {
	trace(message: string, data?: any): void;
	info(message: string, data?: any): void;
	warn(message: string, data?: any): void;
	error(message: string, data?: any): void;
}

function formatData(data: any): string {
	if (data instanceof Error) {
		return data.stack || data.message;
	}
	if (typeof data === 'object' && data !== null) {
		try {
			return JSON.stringify(data);
		} catch {
			return String(data);
		}
	}
	return String(data);
}

class ChannelLogger implements Logger {
	constructor(
		protected readonly output: vscode.LogOutputChannel,
		private readonly scope?: string
	) {}

	private write(level: keyof Logger, message: string, data?: any): void {
		let text = this.scope ? `[${this.scope}] ${message}` : message;
		if (data !== undefined) {
			text += `\n${formatData(data)}`;
		}
		this.output[level](text);
	}

	public trace(message: string, data?: any): void {
		this.write('trace', message, data);
	}

	public info(message: string, data?: any): void {
		this.write('info', message, data);
	}

	public warn(message: string, data?: any): void {
		this.write('warn', message, data);
	}

	public error(message: string, data?: any): void {
		this.write('error', message, data);
	}
}

export default class Log extends ChannelLogger {
	constructor(name: string) {
		super(vscode.window.createOutputChannel(name, { log: true }));
	}

	public scoped(scope: string): Logger {
		return new ChannelLogger(this.output, scope);
	}

	public show(): void {
		this.output.show();
	}

	public dispose(): void {
		this.output.dispose();
	}
}
