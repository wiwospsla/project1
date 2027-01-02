import { TextEncoderWithHandler, LONE_SURROGATES, NON_BINARY } from "../lib/encoding-handler.js";
import { getDefaultCharUnicode } from "../lib/decoding.js";
import { BOM_BYTES } from "../lib/bom-handling.js";
class Utf8Codec {
    constructor(codecOptions) {
        this.bomAware = codecOptions.bomAware;
    }
    createEncoder(options, iconv) {
        const encoder = new InternalEncoderUtf8(iconv.backend);
        return typeof options?.invalidCharHandler === "function"
            ? new TextEncoderWithHandler(encoder, iconv.backend, options.invalidCharHandler, "utf8", LONE_SURROGATES, "\uFFFD")
            : encoder;
    }
    createDecoder(options) {
        return new InternalDecoder(options);
    }
}
class Cesu8Codec {
    constructor(codecOptions) {
        this.bomAware = codecOptions.bomAware;
    }
    createEncoder(_options, iconv) {
        return new InternalEncoderCesu8(iconv.backend);
    }
    createDecoder(options) {
        return new InternalDecoderCesu8(getDefaultCharUnicode(options), !!options?.fatal);
    }
}
class BytesCodec {
    constructor(codecOptions) {
        this.enc = codecOptions.encodingName;
    }
    createEncoder(options, iconv) {
        const encoder = this.enc === "binary"
            ? new InternalEncoderBinary(iconv.backend)
            : new InternalEncoderBaseN(iconv.backend, this.enc);
        if (typeof options?.invalidCharHandler !== "function")
            return encoder;
        const invalid = this.enc === "binary" ? NON_BINARY : this.enc === "hex" ? NON_HEX_CHARACTERS : NON_BASE64_CHARACTERS;
        return new TextEncoderWithHandler(encoder, iconv.backend, options.invalidCharHandler, this.enc, invalid);
    }
    createDecoder(_options, iconv) {
        return this.enc === "base64" ? new InternalDecoderBase64(iconv.backend) : new InternalDecoderBytes(iconv.backend, this.enc);
    }
}
class InternalDecoder {
    constructor(options) {
        this.decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: !!options?.fatal });
    }
    write(buf) {
        return this.decoder.decode(buf, { stream: true });
    }
    end() {
        return this.decoder.decode();
    }
}
class InternalDecoderBytes {
    constructor(backend, encoding) {
        this.backend = backend;
        this.enc = encoding;
    }
    decode(buf) {
        return this.backend.decodeBytes(buf, this.enc);
    }
    write(buf) {
        return this.decode(buf);
    }
    end() {
        return "";
    }
}
class InternalDecoderBase64 extends InternalDecoderBytes {
    #pending = new Uint8Array(3);
    #pendingLength = 0;
    constructor(backend) {
        super(backend, "base64");
    }
    write(buf) {
        let result = "";
        if (this.#pendingLength > 0) {
            const length = Math.min(3 - this.#pendingLength, buf.length);
            this.#pending.set(buf.subarray(0, length), this.#pendingLength);
            this.#pendingLength += length;
            if (this.#pendingLength < 3)
                return "";
            result = this.decode(this.#pending);
            this.#pendingLength = 0;
            buf = buf.subarray(length);
        }
        const completeLength = buf.length - (buf.length % 3);
        if (completeLength > 0)
            result += this.decode(buf.subarray(0, completeLength));
        this.#pending.set(buf.subarray(completeLength));
        this.#pendingLength = buf.length - completeLength;
        return result;
    }
    end() {
        const result = this.decode(this.#pending.subarray(0, this.#pendingLength));
        this.#pendingLength = 0;
        return result;
    }
}
const ABOVE_BYTE = /[\u0100-\uFFFF]/;
function invalidCharacter(char, encoding, index) {
    return new TypeError("Invalid character " + JSON.stringify(char) + " in " + encoding + " at index " + index);
}
class InternalEncoderBinary {
    constructor(backend) {
        this.backend = backend;
    }
    write(str) {
        const index = str.search(ABOVE_BYTE);
        if (index >= 0)
            throw invalidCharacter(String.fromCodePoint(str.codePointAt(index)), "binary", index);
        return this.backend.encodeString(str, "binary");
    }
    end() { }
}
const HEX_GROUP = /^[0-9A-Fa-f]*$/;
const BASE64_GROUP = /^[A-Za-z0-9+/]*={0,2}$/;
const WHITESPACE = /[\t\n\f\r ]+/g;
const NON_HEX_CHARACTERS = /[^0-9A-Fa-f]/gu;
const NON_BASE64_CHARACTERS = /[^A-Za-z0-9+/=\t\n\f\r ]/gu;
function isForgivingBase64(str, bytes) {
    try {
        return atob(str).length === bytes;
    }
    catch {
        return false;
    }
}
class InternalEncoderBaseN {
    #pending = "";
    constructor(backend, encoding) {
        this.backend = backend;
        this.enc = encoding;
    }
    encode(str) {
        const bytes = this.backend.encodeString(str, this.enc);
        if (this.#isValid(str, bytes.length) || (this.enc === "base64" && isForgivingBase64(str, bytes.length)))
            return bytes;
        return this.#reject(str, 0);
    }
    write(str) {
        const pending = this.#pending;
        return this.#writeGroups(pending + str) ??
            (this.enc === "base64" ? this.#writeGroups(pending + str.replace(WHITESPACE, "")) : undefined) ??
            this.#reject(pending + str, pending.length);
    }
    end() {
        const text = this.#pending;
        this.#pending = "";
        return text === "" ? undefined : this.encode(text);
    }
    #isValid(str, bytes) {
        if (this.enc === "hex")
            return bytes === str.length / 2;
        const padding = !str.endsWith("=") ? 0 : str.endsWith("==") ? 2 : 1;
        const extra = str.length % 4;
        return bytes === Math.floor((str.length - padding) * 3 / 4) && extra !== 1 && (padding === 0 || extra === 0) &&
            !str.includes("-") && !str.includes("_");
    }
    #writeGroups(text) {
        const size = this.enc === "hex" ? 2 : 4;
        const length = this.enc === "base64" && text.endsWith("=") ? text.length - 1 : text.length;
        const complete = length - length % size;
        const head = text.slice(0, complete);
        const rest = text.slice(complete);
        if (head.endsWith("=") || !(this.enc === "hex" ? HEX_GROUP : BASE64_GROUP).test(rest))
            return undefined;
        const bytes = this.backend.encodeString(head, this.enc);
        if (!this.#isValid(head, bytes.length))
            return undefined;
        this.#pending = rest;
        return bytes;
    }
    #reject(text, offset) {
        const invalid = this.enc === "hex" ? NON_HEX_CHARACTERS : NON_BASE64_CHARACTERS;
        let index = -offset;
        let padding = 0;
        for (const char of text) {
            if (char.search(invalid) >= 0 || (char === "=" ? ++padding > 2 : padding > 0 && char > " ")) {
                throw invalidCharacter(char, this.enc, index);
            }
            index += char.length;
        }
        throw new TypeError("Incomplete " + this.enc + " input");
    }
}
class InternalEncoderCesu8 {
    constructor(backend) {
        this.backend = backend;
    }
    write(str) {
        const buf = new Uint8Array(str.length * 3);
        let bufIdx = 0;
        for (let i = 0; i < str.length; i++) {
            const charCode = str.charCodeAt(i);
            if (charCode < 0x80) {
                buf[bufIdx++] = charCode;
            }
            else if (charCode < 0x800) {
                buf[bufIdx++] = 0xC0 + (charCode >>> 6);
                buf[bufIdx++] = 0x80 + (charCode & 0x3f);
            }
            else {
                buf[bufIdx++] = 0xE0 + (charCode >>> 12);
                buf[bufIdx++] = 0x80 + ((charCode >>> 6) & 0x3f);
                buf[bufIdx++] = 0x80 + (charCode & 0x3f);
            }
        }
        return this.backend.bytesToResult(buf, bufIdx);
    }
    end() { }
}
const CESU8_BOM = [0xEF, 0xBB, 0xBF];
class InternalDecoderCesu8 {
    #defaultCharUnicode;
    #fatal;
    get [BOM_BYTES]() { return CESU8_BOM; }
    constructor(defaultCharUnicode, fatal) {
        this.acc = 0;
        this.contBytes = 0;
        this.accBytes = 0;
        this.#defaultCharUnicode = defaultCharUnicode;
        this.#fatal = fatal;
    }
    #invalid() {
        if (this.#fatal)
            throw new TypeError("Invalid CESU-8 sequence");
        return this.#defaultCharUnicode;
    }
    write(buf) {
        let acc = this.acc;
        let contBytes = this.contBytes;
        let accBytes = this.accBytes;
        let res = "";
        for (let i = 0; i < buf.length; i++) {
            const curByte = buf[i];
            if ((curByte & 0xC0) !== 0x80) {
                if (contBytes > 0) {
                    res += this.#invalid();
                    contBytes = 0;
                }
                if (curByte < 0x80) {
                    res += String.fromCharCode(curByte);
                }
                else if (curByte < 0xE0) {
                    acc = curByte & 0x1F;
                    contBytes = 1;
                    accBytes = 1;
                }
                else if (curByte < 0xF0) {
                    acc = curByte & 0x0F;
                    contBytes = 2;
                    accBytes = 1;
                }
                else {
                    res += this.#invalid();
                }
            }
            else {
                if (contBytes > 0) {
                    acc = (acc << 6) | (curByte & 0x3f);
                    contBytes--;
                    accBytes++;
                    if (contBytes === 0) {
                        if (accBytes === 2 && acc < 0x80 && acc > 0) {
                            res += this.#invalid();
                        }
                        else if (accBytes === 3 && acc < 0x800) {
                            res += this.#invalid();
                        }
                        else {
                            res += String.fromCharCode(acc);
                        }
                    }
                }
                else {
                    res += this.#invalid();
                }
            }
        }
        this.acc = acc;
        this.contBytes = contBytes;
        this.accBytes = accBytes;
        return res;
    }
    end() {
        if (this.contBytes > 0) {
            this.contBytes = 0;
            return this.#invalid();
        }
    }
}
class InternalEncoderUtf8 {
    constructor(backend) {
        this.backend = backend;
        this.highSurrogate = "";
    }
    write(str) {
        if (this.highSurrogate) {
            str = this.highSurrogate + str;
            this.highSurrogate = "";
        }
        if (str.length > 0) {
            const charCode = str.charCodeAt(str.length - 1);
            if (charCode >= 0xd800 && charCode < 0xdc00) {
                this.highSurrogate = str[str.length - 1];
                str = str.slice(0, str.length - 1);
            }
        }
        return this.backend.encodeString(str, "utf8");
    }
    end() {
        if (this.highSurrogate) {
            const str = this.highSurrogate;
            this.highSurrogate = "";
            return this.backend.encodeString(str, "utf8");
        }
    }
}
export const utf8 = { type: "_utf8", bomAware: true };
export const cesu8 = { type: "_cesu8", bomAware: true };
export const unicode11utf8 = "utf8";
export const binary = { type: "_bytes" };
export const base64 = { type: "_bytes" };
export const hex = { type: "_bytes" };
export const _utf8 = Utf8Codec;
export const _cesu8 = Cesu8Codec;
export const _bytes = BytesCodec;
