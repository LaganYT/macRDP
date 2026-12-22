/*
 * noVNC-ARD: Synchronous SHA-1 implementation
 */

const _w = new Int32Array(80);
const _h = new Int32Array(5);
const _tail = new Uint8Array(128);

// Hash one 64-byte block of `m` at `p` into _h.
function sha1Block(m, p) {
    const w = _w;
    for (let i = 0; i < 16; i++, p += 4) {
        w[i] = (m[p] << 24) | (m[p + 1] << 16) | (m[p + 2] << 8) | m[p + 3];
    }
    for (let i = 16; i < 80; i++) {
        const t = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
        w[i] = (t << 1) | (t >>> 31);
    }

    let a = _h[0], b = _h[1], c = _h[2], d = _h[3], e = _h[4];
    let i = 0;
    for (; i < 20; i++) {
        const t = (((a << 5) | (a >>> 27)) + (d ^ (b & (c ^ d))) + e + 0x5A827999 + w[i]) | 0;
        e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t;
    }
    for (; i < 40; i++) {
        const t = (((a << 5) | (a >>> 27)) + (b ^ c ^ d) + e + 0x6ED9EBA1 + w[i]) | 0;
        e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t;
    }
    for (; i < 60; i++) {
        const t = (((a << 5) | (a >>> 27)) + ((b & c) | (d & (b | c))) + e - 0x70E44324 + w[i]) | 0;
        e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t;
    }
    for (; i < 80; i++) {
        const t = (((a << 5) | (a >>> 27)) + (b ^ c ^ d) + e - 0x359D3E2A + w[i]) | 0;
        e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t;
    }
    _h[0] += a; _h[1] += b; _h[2] += c; _h[3] += d; _h[4] += e;
}

export function SHA1(data) {
    const length = data.length;
    _h[0] = 0x67452301;
    _h[1] = 0xEFCDAB89;
    _h[2] = 0x98BADCFE;
    _h[3] = 0x10325476;
    _h[4] = 0xC3D2E1F0;

    const whole = length - (length % 64);
    for (let p = 0; p < whole; p += 64) sha1Block(data, p);

    // The rest of the message, the end bit and the length in bits.
    const tail = _tail;
    const rest = length - whole;
    const tailLength = rest < 56 ? 64 : 128;
    tail.fill(0);
    for (let i = 0; i < rest; i++) tail[i] = data[whole + i];
    tail[rest] = 0x80;
    const view = new DataView(tail.buffer);
    view.setUint32(tailLength - 8, Math.floor(length / 0x20000000), false);
    view.setUint32(tailLength - 4, (length << 3) >>> 0, false);
    for (let p = 0; p < tailLength; p += 64) sha1Block(tail, p);

    const result = new Uint8Array(20);
    const out = new DataView(result.buffer);
    for (let i = 0; i < 5; i++) out.setInt32(i * 4, _h[i], false);
    return result;
}
