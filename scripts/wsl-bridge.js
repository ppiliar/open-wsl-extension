'use strict';

const net = require('net');

const port = Number(process.argv[1]);
const socket = net.connect({ host: '127.0.0.1', port }, () => {
	socket.setNoDelay(true);
	process.stderr.write('READY\n');
	process.stdin.pipe(socket);
	socket.pipe(process.stdout);
});

socket.on('error', (err) => {
	const msg = err && err.message ? err.message : String(err);
	process.stderr.write(msg + '\n');
	process.exitCode = 1;
});

socket.on('close', (hadError) => {
	if (hadError) {
		process.exitCode = 1;
	}
	process.stdin.destroy();
});

process.stdin.on('error', () => {
	process.exitCode = 1;
	socket.destroy();
});

process.stdout.on('error', () => {
	process.exitCode = 1;
	socket.destroy();
});

process.stderr.on('error', () => { });
