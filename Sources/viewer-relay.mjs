import { startRelay } from './noVNC-ARD/relay/relay.mjs';
import { fileURLToPath } from 'node:url';

const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid macRDP relay port');
}

// Load modules concurrently with the local probe. Only the parent can
// release the gate. Cancellation or a malformed signal never opens a socket.
if (process.argv[3] === '--prepare') {
    const authorized = await new Promise(resolve => {
        process.stdin.once('end', () => resolve(false));
        process.stdin.once('data', bytes => resolve(bytes.length === 1 && bytes[0] === 1));
    });
    if (!authorized || process.stdin.readableEnded) process.exit(0);
}

const authToken = process.env.RMACDP_RELAY_TOKEN || '';
if (!authToken) {
    throw new Error('Missing RMACDP_RELAY_TOKEN');
}

const relay = await startRelay({
    listen: 0,
    host: '127.0.0.1',
    targetHost: '127.0.0.1',
    targetPort: port,
    web: fileURLToPath(new URL('./noVNC-ARD/', import.meta.url)),
    udpPorts: [],
    maxTcpTargets: 1,
    authToken,
    log: () => {},
});

process.stdout.write(relay.port + '\n');

// EOF and SIGTERM both stop the relay once. close() is idempotent and bounded,
// so a stuck socket cannot keep this process alive for ever.
let stopping = false;
function stop() {
    if (stopping) return;
    stopping = true;
    void relay.close().then(() => process.exit(0));
}
process.stdin.once('end', stop);
if (process.stdin.readableEnded) stop();
else process.stdin.resume();
process.once('SIGTERM', () => { process.stdin.destroy(); stop(); });
