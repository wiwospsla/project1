import { isAscii } from "node:buffer";
const SHORT_UTF16_LENGTH = 16;
const units = new Uint16Array(4096);
const unitBytes = Buffer.from(units.buffer);
const READS_LOW_BYTE = Buffer.from("\u0141a", "hex").length > 0;
const fillBytes = Uint8Array.prototype.fill;
export default {
    isAscii,
    encodeUtf16(str, bigEndian) {
        if (str.length <= SHORT_UTF16_LENGTH)
            return encodeShortUtf16(str, bigEndian);
        const bytes = Buffer.from(str, "utf16le");
        return bigEndian ? bytes.swap16() : bytes;
    },
    decodeUtf16(bytes, bigEndian) {
        if (bigEndian)
            return Buffer.from(bytes).swap16().toString("ucs2");
        const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return buf.toString("ucs2");
    },
    readUnits(str, start) {
        unitBytes.write(start === 0 && str.length <= units.length ? str : str.slice(start, start + units.length), "utf16le");
        return units;
    },
    encodeString(str, encoding) {
        if (READS_LOW_BYTE && (encoding === "hex" || encoding === "base64") && Buffer.byteLength(str) !== str.length)
            return Buffer.alloc(0);
        return Buffer.from(str, encoding);
    },
    decodeBytes(bytes, encoding) {
        const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return buf.toString(encoding === "ascii" ? "binary" : encoding);
    },
    copyBytes(bytes) {
        return Buffer.from(bytes);
    },
    allocBytes(numBytes, fill) {
        if (numBytes <= 1024)
            return fillBytes.call(Buffer.allocUnsafe(numBytes), fill ?? 0);
        return Buffer.alloc(numBytes, fill);
    },
    bytesToResult(bytes, finalLen) {
        if (finalLen === 0)
            return Buffer.alloc(0);
        if (finalLen === bytes.length && Buffer.isBuffer(bytes))
            return bytes;
        return Buffer.from(bytes.buffer, bytes.byteOffset, finalLen);
    },
    concatByteResults(bufs) {
        return Buffer.concat(bufs);
    },
    allocRawChars(numChars) {
        return new Uint16Array(numChars);
    },
    rawCharsToResult(rawChars, finalLen) {
        if (finalLen === 0) {
            return "";
        }
        if (rawChars.length <= 32) {
            const chars = finalLen === rawChars.length ? rawChars : rawChars.slice(0, finalLen);
            return String.fromCharCode.apply(null, chars);
        }
        return Buffer.from(rawChars.buffer, rawChars.byteOffset, finalLen * Uint16Array.BYTES_PER_ELEMENT)
            .toString("ucs2");
    }
};
function encodeShortUtf16(str, bigEndian) {
    const bytes = Buffer.alloc(str.length * 2);
    const low = bigEndian ? 1 : 0;
    for (let i = 0; i < str.length; i++) {
        const char = str.charCodeAt(i);
        bytes[i * 2 + low] = char;
        bytes[i * 2 + 1 - low] = char >> 8;
    }
    return bytes;
}
