const PLUS = 0x2b;
const MINUS = 0x2d;
const AMP = 0x26;
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_IMAP = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+,";
function buildBytes(alphabet) {
    const bytes = new Uint8Array(64);
    for (let value = 0; value < 64; value++) {
        bytes[value] = alphabet.charCodeAt(value);
    }
    return bytes;
}
function buildInv(alphabet) {
    const inv = new Int8Array(256).fill(-1);
    for (let value = 0; value < alphabet.length; value++) {
        inv[alphabet.charCodeAt(value)] = value;
    }
    return inv;
}
const BASE64_BYTES = buildBytes(BASE64);
const BASE64_IMAP_BYTES = buildBytes(BASE64_IMAP);
const INV = buildInv(BASE64);
const INV_IMAP = buildInv(BASE64_IMAP);
INV_IMAP["/".charCodeAt(0)] = 63;
const UTF7_DIRECT = new Uint8Array(128);
const UTF7_DIRECT_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789" +
    "'(),-./:?" +
    "!\"#$%&*;<=>@[]^_`{|}" +
    " \t\n\r";
for (let index = 0; index < UTF7_DIRECT_CHARS.length; index++) {
    UTF7_DIRECT[UTF7_DIRECT_CHARS.charCodeAt(index)] = 1;
}
function utf7IsDirect(code) {
    return code < 128 && UTF7_DIRECT[code] === 1;
}
const UTF7_NONDIRECT = new RegExp("[^" + UTF7_DIRECT_CHARS.replace(/[\]\\^-]/g, "\\$&") + "]", "g");
const latin1Decoder = new TextDecoder("latin1");
const LATIN1_DECODER_MIN_BYTES = 64;
const utf16leDecoder = new TextDecoder("utf-16le", { ignoreBOM: true });
const TEXT_DECODER_MIN_UNITS = 64;
const utf16beDecoder = new TextDecoder("utf-16be", { ignoreBOM: true });
const HAS_FROM_BASE64 = typeof Uint8Array.fromBase64 === "function";
const FROM_BASE64_MIN_UNITS = 128;
const SMALL_RUN_MAX_UNITS = 40;
const NON_ASCII = /[\u0080-\uffff]/g;
const HIGH_SURROGATE_AT_END = /[\uD800-\uDBFF]$/;
const CHARS_CHUNK = 8192;
function charsFromUnits(units, length) {
    let result = "";
    for (let offset = 0; offset < length; offset += CHARS_CHUNK) {
        result += String.fromCharCode.apply(null, units.subarray(offset, Math.min(offset + CHARS_CHUNK, length)));
    }
    return result;
}
const asciiEncoder = new TextEncoder();
const DIRECT_BULK_MIN = 16;
const HAS_TO_BASE64 = typeof Uint8Array.prototype.toBase64 === "function";
const TO_BASE64_MIN_UNITS = 64;
let base64Scratch = new Uint8Array(0);
function flushBase64Tail(out, pos, bits, nbits, bytes) {
    if (nbits > 0) {
        out[pos++] = bytes[(bits << (6 - nbits)) & 0x3f];
    }
    return pos;
}
function copyDirectRun(str, from, to, out, pos) {
    if (to - from >= DIRECT_BULK_MIN) {
        return pos + asciiEncoder.encodeInto(str.slice(from, to), out.subarray(pos)).written;
    }
    for (let index = from; index < to; index++) {
        out[pos++] = str.charCodeAt(index);
    }
    return pos;
}
function encodeBase64Run(str, from, to, out, pos, bytes) {
    if (HAS_TO_BASE64 && to - from >= TO_BASE64_MIN_UNITS) {
        const byteCount = (to - from) * 2;
        if (base64Scratch.length < byteCount) {
            base64Scratch = new Uint8Array(byteCount);
        }
        let bytePos = 0;
        for (let index = from; index < to; index++) {
            const code = str.charCodeAt(index);
            base64Scratch[bytePos++] = code >> 8;
            base64Scratch[bytePos++] = code & 0xff;
        }
        out[pos++] = PLUS;
        const view = byteCount === base64Scratch.length ? base64Scratch : base64Scratch.subarray(0, byteCount);
        pos += asciiEncoder.encodeInto(view.toBase64({ omitPadding: true }), out.subarray(pos)).written;
        out[pos++] = MINUS;
        return pos;
    }
    out[pos++] = PLUS;
    let bits = 0;
    let nbits = 0;
    for (let index = from; index < to; index++) {
        bits = (bits << 16) | str.charCodeAt(index);
        nbits += 16;
        while (nbits >= 6) {
            nbits -= 6;
            out[pos++] = bytes[(bits >> nbits) & 0x3f];
            bits &= (1 << nbits) - 1;
        }
    }
    pos = flushBase64Tail(out, pos, bits, nbits, bytes);
    out[pos++] = MINUS;
    return pos;
}
class Utf7Codec {
    createEncoder(options, iconv) {
        return new Utf7Encoder(iconv.backend);
    }
    createDecoder(options, iconv) {
        return new Utf7Decoder("+", INV, false, !!options?.fatal, iconv.backend);
    }
    get bomAware() { return true; }
}
class Utf7IMAPCodec {
    createEncoder(options, iconv) {
        return new Utf7IMAPEncoder(iconv.backend);
    }
    createDecoder(options, iconv) {
        return new Utf7Decoder("&", INV_IMAP, true, !!options?.fatal, iconv.backend);
    }
    get bomAware() { return true; }
}
class Utf7Encoder {
    constructor(backend) {
        this.backend = backend;
    }
    write(str) {
        const length = str.length;
        const out = this.backend.allocBytes(length * 3 + 2);
        let pos = 0;
        let cursor = 0;
        while (cursor < length) {
            const near = Math.min(length, cursor + DIRECT_BULK_MIN);
            let next = 0;
            while (cursor < near && utf7IsDirect(next = str.charCodeAt(cursor))) {
                out[pos++] = next;
                cursor++;
            }
            if (cursor === near && cursor < length) {
                const directStart = cursor;
                UTF7_NONDIRECT.lastIndex = cursor;
                const match = UTF7_NONDIRECT.exec(str);
                cursor = match ? match.index : length;
                pos = copyDirectRun(str, directStart, cursor, out, pos);
            }
            if (cursor >= length) {
                break;
            }
            const code = str.charCodeAt(cursor);
            if (code === PLUS && (cursor + 1 >= length || utf7IsDirect(str.charCodeAt(cursor + 1)))) {
                out[pos++] = PLUS;
                out[pos++] = MINUS;
                cursor++;
                continue;
            }
            let runEnd = cursor + 1;
            while (runEnd < length && !utf7IsDirect(str.charCodeAt(runEnd))) {
                runEnd++;
            }
            pos = encodeBase64Run(str, cursor, runEnd, out, pos, BASE64_BYTES);
            cursor = runEnd;
        }
        return this.backend.bytesToResult(out, pos);
    }
    end() { }
}
class Utf7IMAPEncoder {
    constructor(backend) {
        this.backend = backend;
        this.inBase64 = false;
        this.bits = 0;
        this.nbits = 0;
    }
    write(str) { return this.#encode(str, false); }
    encode(str) { return this.#encode(str, true); }
    #encode(str, final) {
        const out = this.backend.allocBytes(str.length * 4 + 4);
        let { inBase64, bits, nbits } = this;
        let pos = 0;
        for (let cursor = 0; cursor < str.length; cursor++) {
            const code = str.charCodeAt(cursor);
            if (code >= 0x20 && code <= 0x7e) {
                if (inBase64) {
                    pos = flushBase64Tail(out, pos, bits, nbits, BASE64_IMAP_BYTES);
                    out[pos++] = MINUS;
                    inBase64 = false;
                    bits = nbits = 0;
                }
                out[pos++] = code;
                if (code === AMP) {
                    out[pos++] = MINUS;
                }
            }
            else {
                if (!inBase64) {
                    out[pos++] = AMP;
                    inBase64 = true;
                }
                bits = (bits << 16) | code;
                if (nbits === 0) {
                    out[pos++] = BASE64_IMAP_BYTES[code >> 10];
                    out[pos++] = BASE64_IMAP_BYTES[(code >> 4) & 0x3f];
                    nbits = 4;
                }
                else {
                    nbits -= 2;
                    out[pos++] = BASE64_IMAP_BYTES[(bits >> (nbits + 12)) & 0x3f];
                    out[pos++] = BASE64_IMAP_BYTES[(bits >> (nbits + 6)) & 0x3f];
                    out[pos++] = BASE64_IMAP_BYTES[(bits >> nbits) & 0x3f];
                }
            }
        }
        if (final && inBase64) {
            pos = flushBase64Tail(out, pos, bits, nbits, BASE64_IMAP_BYTES);
            out[pos++] = MINUS;
            inBase64 = false;
            bits = nbits = 0;
        }
        this.inBase64 = inBase64;
        this.bits = bits;
        this.nbits = nbits;
        return this.backend.bytesToResult(out, pos);
    }
    end() {
        return this.inBase64 ? this.#encode("", true) : undefined;
    }
}
class Utf7Decoder {
    #fatal;
    #highSurrogate;
    constructor(shiftIn, inv, imap, fatal, backend) {
        this.backend = backend;
        this.shiftIn = shiftIn;
        this.inv = inv;
        this.imap = imap;
        this.#fatal = fatal;
        this.#highSurrogate = "";
        this.inBase64 = false;
        this.pending = "";
        this.sawBase64 = false;
        this.units = new Uint16Array(0);
    }
    #invalid() {
        if (this.#fatal)
            throw new TypeError("Invalid UTF-7 sequence");
        return "\uFFFD";
    }
    #checkSurrogates(result, final) {
        result = this.#highSurrogate + result;
        this.#highSurrogate = "";
        if (!final && HIGH_SURROGATE_AT_END.test(result)) {
            this.#highSurrogate = result.slice(-1);
            result = result.slice(0, -1);
        }
        return result.isWellFormed() ? result : this.#invalid();
    }
    _decodeBase64(base64) {
        const length = base64.length;
        if (((length * 3) >> 3) < SMALL_RUN_MAX_UNITS) {
            const inv = this.inv;
            let bits = 0;
            let nbits = 0;
            let result = "";
            for (let pos = 0; pos < length; pos++) {
                bits = (bits << 6) | inv[base64.charCodeAt(pos)];
                nbits += 6;
                if (nbits >= 16) {
                    nbits -= 16;
                    result += String.fromCharCode((bits >> nbits) & 0xffff);
                    bits &= (1 << nbits) - 1;
                }
            }
            return result;
        }
        const std = this.imap ? base64.replace(/,/g, "/") : base64;
        if (HAS_FROM_BASE64 && ((std.length * 3) >> 3) >= FROM_BASE64_MIN_UNITS) {
            const bytes = Uint8Array.fromBase64(std, { lastChunkHandling: "loose" });
            const unitCount = bytes.length >> 1;
            let hasSurrogate = false;
            for (let bytePos = 0; bytePos < unitCount * 2; bytePos += 2) {
                if (bytes[bytePos] >= 0xd8 && bytes[bytePos] <= 0xdf) {
                    hasSurrogate = true;
                    break;
                }
            }
            if (!hasSurrogate) {
                return utf16beDecoder.decode(bytes.subarray(0, unitCount * 2));
            }
            if (this.units.length < unitCount) {
                this.units = new Uint16Array(unitCount);
            }
            const units = this.units;
            for (let unitPos = 0, bytePos = 0; unitPos < unitCount; unitPos++, bytePos += 2) {
                units[unitPos] = (bytes[bytePos] << 8) | bytes[bytePos + 1];
            }
            return charsFromUnits(units, unitCount);
        }
        const bytes = atob(std);
        const unitCount = bytes.length >> 1;
        if (this.units.length < unitCount) {
            this.units = new Uint16Array(unitCount);
        }
        const units = this.units;
        let hasSurrogate = false;
        for (let unitPos = 0, bytePos = 0; unitPos < unitCount; unitPos++, bytePos += 2) {
            const unit = (bytes.charCodeAt(bytePos) << 8) | bytes.charCodeAt(bytePos + 1);
            if (unit >= 0xd800 && unit <= 0xdfff) {
                hasSurrogate = true;
            }
            units[unitPos] = unit;
        }
        if (!hasSurrogate && unitCount >= TEXT_DECODER_MIN_UNITS) {
            return utf16leDecoder.decode(new Uint8Array(units.buffer, units.byteOffset, unitCount * 2));
        }
        return charsFromUnits(units, unitCount);
    }
    _decodeRun(base64) {
        const length = base64.length;
        if (length === 0) {
            return "";
        }
        const leftover = (6 * length) % 16;
        let bad = leftover > 4;
        if (!bad && leftover > 0 && (this.inv[base64.charCodeAt(length - 1)] & ((1 << leftover) - 1)) !== 0) {
            bad = true;
        }
        const decoded = this._decodeBase64(length % 4 === 1 ? base64.slice(0, -1) : base64);
        return bad ? decoded + this.#invalid() : decoded;
    }
    write(buf) {
        const chars = buf.length < LATIN1_DECODER_MIN_BYTES
            ? this.backend.decodeBytes(buf, "binary")
            : latin1Decoder.decode(buf);
        const length = chars.length;
        let result = "";
        let cursor = 0;
        let hasNonAscii = -1;
        while (cursor < length) {
            if (!this.inBase64) {
                const shift = chars.indexOf(this.shiftIn, cursor);
                const directEnd = shift === -1 ? length : shift;
                if (directEnd > cursor) {
                    if (hasNonAscii === -1) {
                        hasNonAscii = chars.search(NON_ASCII) !== -1 ? 1 : 0;
                    }
                    const segment = chars.slice(cursor, directEnd);
                    if (hasNonAscii === 0) {
                        result += segment;
                    }
                    else {
                        result += this.#fatal && segment.search(NON_ASCII) !== -1 ? this.#invalid() : segment.replace(NON_ASCII, "�");
                    }
                }
                if (shift === -1) {
                    break;
                }
                this.inBase64 = true;
                this.sawBase64 = false;
                cursor = shift + 1;
            }
            else {
                let runEnd = cursor;
                while (runEnd < length && this.inv[buf[runEnd]] !== -1) {
                    runEnd++;
                }
                if (runEnd > cursor) {
                    this.sawBase64 = true;
                }
                if (runEnd === length) {
                    const accumulated = this.pending + chars.slice(cursor);
                    const aligned = accumulated.length - (accumulated.length % 8);
                    result += this._decodeBase64(accumulated.slice(0, aligned));
                    this.pending = accumulated.slice(aligned);
                    return this.#fatal ? this.#checkSurrogates(result, false) : result;
                }
                const runChars = this.pending + chars.slice(cursor, runEnd);
                this.pending = "";
                const terminator = buf[runEnd];
                if (!this.sawBase64) {
                    result += terminator === MINUS ? this.shiftIn : this.#invalid();
                }
                else {
                    result += this._decodeRun(runChars);
                }
                cursor = terminator === MINUS ? runEnd + 1 : runEnd;
                this.inBase64 = false;
                this.sawBase64 = false;
            }
        }
        return this.#fatal ? this.#checkSurrogates(result, false) : result;
    }
    end() {
        let result = "";
        if (this.inBase64)
            result = this.sawBase64 ? this._decodeRun(this.pending) : this.#invalid();
        if (this.#fatal)
            result = this.#checkSurrogates(result, true);
        this.inBase64 = false;
        this.pending = "";
        this.sawBase64 = false;
        return result.length > 0 ? result : undefined;
    }
}
export const utf7 = Utf7Codec;
export const unicode11utf7 = "utf7";
export const utf7imap = Utf7IMAPCodec;
