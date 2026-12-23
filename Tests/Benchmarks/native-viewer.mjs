// Exercise the built app's actual RFB loop inside a hidden WKWebView.
// No remote session. Only serve packaged resources on an ephemeral loopback port.
import {spawn} from 'node:child_process';
import {createDeflate, constants} from 'node:zlib';
import {once} from 'node:events';
import {resolve} from 'node:path';
import {pathToFileURL, fileURLToPath} from 'node:url';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
const resources = resolve(process.argv[2] || 'dist/macRDP.app', 'Contents/Resources');
const {startRelay} = await import(pathToFileURL(resources + '/noVNC-ARD/relay/relay.mjs'));
const relay = await startRelay({listen:0, host:'127.0.0.1', targetHost:'127.0.0.1',
    targetPort:1, udpPorts:[], web:resources + '/noVNC-ARD', log:()=>{}});
const dir = mkdtempSync(tmpdir() + '/rmacdp-wk-');
try {
    const stream = createDeflate();
    const chunks = [], wire = [];
    stream.on('data', part => chunks.push(part));
    for (const [width,height] of [[1280,720],[1366,768],[1600,900],[1920,1080]]) {
        for (const color of ['7c00','03e0']) {
            stream.write(Buffer.alloc(width*height*2, color, 'hex'));
            await new Promise(resolve => stream.flush(constants.Z_SYNC_FLUSH, resolve));
            const data = Buffer.concat(chunks.splice(0));
            const header = Buffer.alloc(20);
            header.writeUInt16BE(1,2);
            header.writeUInt16BE(width,8);
            header.writeUInt16BE(height,10);
            header.writeUInt32BE(1002,12);
            header.writeUInt32BE(data.length,16);
            wire.push(header,data);
        }
    }
    stream.destroy();
    writeFileSync(dir+'/frames', Buffer.concat(wire).toString('base64'));
    const swift = fileURLToPath(new URL('./native-viewer.swift',import.meta.url));
    const child = spawn('/usr/bin/swift',[swift,String(relay.port),dir+'/frames'], {stdio:'inherit'});
    const [status] = await once(child,'exit');
    process.exitCode = status ?? 1;
} finally {
    await relay.close();
    rmSync(dir,{recursive:true,force:true});
}
