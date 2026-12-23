// The received stream is decrypted and checked by hand-written code. Compare it
// with Node's own implementation at every length that takes a different path.

import test from 'node:test';
import assert from 'node:assert/strict';
import {createCipheriv, createHash, randomBytes} from 'node:crypto';
import {SHA1} from '../Vendor/noVNC-ARD/ard/crypto/sha1.js';
import {AES128CBC} from '../Vendor/noVNC-ARD/ard/crypto/aes128.js';

test('SHA-1 matches at every padding length and for a large record', () => {
    for (const length of [...Array(200).keys(), 65535]) {
        const data = new Uint8Array(randomBytes(length));
        assert.equal(Buffer.from(SHA1(data)).toString('hex'),
                     createHash('sha1').update(data).digest('hex'), `length ${length}`);
    }
});

test('CBC matches across chained records and leaves its input alone', () => {
    const key = randomBytes(16);
    const reference = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 7)).setAutoPadding(false);
    const cipher = new AES128CBC(new Uint8Array(key));
    let iv = new Uint8Array(16).fill(7);
    for (const blocks of [1, 2, 33, 0, 500]) {
        const clear = new Uint8Array(randomBytes(blocks * 16));
        const sealed = new Uint8Array(reference.update(clear));
        const before = sealed.slice();
        const encrypted = cipher.encrypt(clear, iv);
        const decrypted = cipher.decrypt(sealed, iv);
        assert.deepEqual(encrypted.data, sealed);
        assert.deepEqual(decrypted.data, clear);
        assert.deepEqual(sealed, before);
        assert.deepEqual(decrypted.iv, encrypted.iv);
        iv = decrypted.iv;
    }
    assert.equal(cipher.decrypt(new Uint8Array(15), iv), null);
});
