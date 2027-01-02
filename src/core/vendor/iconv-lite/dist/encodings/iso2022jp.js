import { getJis0208 } from "./jis.js";
import { getDefaultCharByte, TextEncoderWithHandler } from "../lib/encoding-handler.js";
import { getDefaultCharUnicode, replaceDecodeErrors, asciiPrefixLength, getUnits, NATIVE_ASCII_MIN_BYTES } from "../lib/decoding.js";
const ESC = 0x1b;
const ASCII = 0;
const ROMAN = 1;
const KATAKANA = 2;
const LEAD = 3;
const TRAIL = 4;
const ESCAPE_START = 5;
const ESCAPE = 6;
const KATAKANA_INDEX = "。「」、・ヲァィゥェォャュョッーアイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワン゛゜";
function remapCodePoint(code) {
    if (code === 0x2212)
        return 0xff0d;
    return code >= 0xff61 && code <= 0xff9f ? KATAKANA_INDEX.charCodeAt(code - 0xff61) : code;
}
class Iso2022JpCodec {
    constructor() {
        this.encodeTable = new Uint16Array(0x10000);
        this.decodeTable = getJis0208();
        for (let pointer = 0; pointer < this.decodeTable.length; pointer++) {
            const codePoint = this.decodeTable[pointer];
            if (codePoint && this.encodeTable[codePoint] === 0)
                this.encodeTable[codePoint] = pointer + 1;
        }
    }
    createEncoder(options, iconv) {
        const encoder = new Iso2022JpEncoder(this, iconv.backend, options);
        const handler = options?.invalidCharHandler;
        return handler
            ? new TextEncoderWithHandler(encoder, iconv.backend, (char, index) => handler(char === "\x0e" || char === "\x0f" || char === "\x1b" ? "\uFFFD" : char, index), "iso-2022-jp", char => {
                const code = remapCodePoint(char.codePointAt(0));
                return (code < 0x80 && code !== 0x0e && code !== 0x0f && code !== ESC) ||
                    code === 0xa5 || code === 0x203e || (code <= 0xffff && this.encodeTable[code] !== 0);
            }, "\uFFFD")
            : encoder;
    }
    createDecoder(options, iconv) {
        return new Iso2022JpDecoder(this, iconv.backend, options);
    }
    get bomAware() { return false; }
}
class Iso2022JpEncoder {
    #defaultByte;
    #legacy;
    constructor(codec, backend, options) {
        this.encodeTable = codec.encodeTable;
        this.backend = backend;
        const defaultByte = getDefaultCharByte(options);
        if (defaultByte >= 0x80 || defaultByte === 0x0e || defaultByte === 0x0f || defaultByte === ESC) {
            throw new TypeError("ISO-2022-JP defaultCharByte must be an ASCII byte other than ESC, SO or SI");
        }
        this.#defaultByte = defaultByte;
        this.#legacy = !!options?.encodeLegacyChars;
        this.state = ASCII;
        this.leadSurrogate = -1;
    }
    _shift(out, pos, state) {
        out[pos++] = ESC;
        if (state === LEAD) {
            out[pos++] = 0x24;
            out[pos++] = 0x42;
        }
        else {
            out[pos++] = 0x28;
            out[pos++] = state === ROMAN ? 0x4a : state === KATAKANA ? 0x49 : 0x42;
        }
        this.state = state;
        return pos;
    }
    _unmappable(out, pos) {
        return this._encodeChar(this.#defaultByte, out, pos);
    }
    _encodeChar(code, out, pos) {
        if (code < 0x80) {
            if (code === 0x0e || code === 0x0f || code === ESC) {
                return this._unmappable(out, pos);
            }
            if (this.state !== ASCII &&
                !(this.state === ROMAN && code !== 0x5c && code !== 0x7e)) {
                pos = this._shift(out, pos, ASCII);
            }
            out[pos++] = code;
            return pos;
        }
        if (code === 0xa5 || code === 0x203e) {
            if (this.state !== ROMAN) {
                pos = this._shift(out, pos, ROMAN);
            }
            out[pos++] = code === 0xa5 ? 0x5c : 0x7e;
            return pos;
        }
        const pointer = this.encodeTable[remapCodePoint(code)] - 1;
        if (pointer < 0) {
            return this._unmappable(out, pos);
        }
        if (this.state !== LEAD) {
            pos = this._shift(out, pos, LEAD);
        }
        out[pos++] = 0x21 + ((pointer / 94) | 0);
        out[pos++] = 0x21 + (pointer % 94);
        return pos;
    }
    write(str) {
        const out = new Uint8Array(str.length * 5 + 4);
        const legacy = this.#legacy;
        let pos = 0;
        for (let index = 0; index < str.length; index++) {
            const code = str.charCodeAt(index);
            if (this.leadSurrogate !== -1) {
                this.leadSurrogate = -1;
                pos = this._unmappable(out, pos);
                if (code >= 0xdc00 && code <= 0xdfff) {
                    continue;
                }
            }
            if (code >= 0xd800 && code <= 0xdbff) {
                this.leadSurrogate = code;
                continue;
            }
            if (legacy && code >= 0xff61 && code <= 0xff9f) {
                if (this.state !== KATAKANA) {
                    pos = this._shift(out, pos, KATAKANA);
                }
                out[pos++] = code - 0xff40;
                continue;
            }
            pos = this._encodeChar(code, out, pos);
        }
        return this.backend.bytesToResult(out, pos);
    }
    end() {
        const out = new Uint8Array(4);
        let pos = 0;
        if (this.leadSurrogate !== -1) {
            this.leadSurrogate = -1;
            pos = this._unmappable(out, pos);
        }
        if (this.state !== ASCII) {
            pos = this._shift(out, pos, ASCII);
        }
        return pos > 0 ? this.backend.bytesToResult(out, pos) : undefined;
    }
}
function isPlainAscii(bytes) {
    return bytes[0] !== ESC && !bytes.includes(ESC) && !bytes.includes(0x0E) && !bytes.includes(0x0F) &&
        asciiPrefixLength(bytes) === bytes.length;
}
class Iso2022JpDecoder {
    #replacement;
    #fatal;
    #errors;
    constructor(codec, backend, options) {
        this.decodeTable = codec.decodeTable;
        this.backend = backend;
        this.#replacement = getDefaultCharUnicode(options);
        this.#fatal = !!options?.fatal;
        this._reset();
    }
    _error(out, pos) {
        if (this.#fatal)
            throw new TypeError("Invalid ISO-2022-JP sequence");
        this.#errors?.push(pos);
        out[pos] = 0xfffd;
        return pos + 1;
    }
    _reset() {
        this.state = ASCII;
        this.outputState = ASCII;
        this.lead = 0;
        this.output = false;
        this.reprocess = false;
    }
    _decodeByte(byte, out, pos) {
        switch (this.state) {
            case ASCII:
            case ROMAN:
                if (byte === ESC) {
                    this.state = ESCAPE_START;
                    return pos;
                }
                this.output = false;
                if (byte >= 0x80 || byte === 0x0e || byte === 0x0f) {
                    pos = this._error(out, pos);
                }
                else if (this.state === ROMAN && byte === 0x5c) {
                    out[pos++] = 0xa5;
                }
                else if (this.state === ROMAN && byte === 0x7e) {
                    out[pos++] = 0x203e;
                }
                else {
                    out[pos++] = byte;
                }
                return pos;
            case KATAKANA:
                if (byte === ESC) {
                    this.state = ESCAPE_START;
                    return pos;
                }
                this.output = false;
                if (byte >= 0x21 && byte <= 0x5f) {
                    out[pos++] = 0xff61 - 0x21 + byte;
                }
                else {
                    pos = this._error(out, pos);
                }
                return pos;
            case LEAD:
                if (byte === ESC) {
                    this.state = ESCAPE_START;
                    return pos;
                }
                this.output = false;
                if (byte >= 0x21 && byte <= 0x7e) {
                    this.lead = byte;
                    this.state = TRAIL;
                }
                else {
                    pos = this._error(out, pos);
                }
                return pos;
            case TRAIL:
                if (byte === ESC) {
                    this.state = ESCAPE_START;
                    pos = this._error(out, pos);
                    return pos;
                }
                this.state = LEAD;
                if (byte >= 0x21 && byte <= 0x7e) {
                    const codePoint = this.decodeTable[(this.lead - 0x21) * 94 + byte - 0x21];
                    if (codePoint !== 0) {
                        out[pos++] = codePoint;
                    }
                    else {
                        pos = this._error(out, pos);
                    }
                }
                else {
                    pos = this._error(out, pos);
                }
                return pos;
            case ESCAPE_START:
                if (byte === 0x24 || byte === 0x28) {
                    this.lead = byte;
                    this.state = ESCAPE;
                    return pos;
                }
                this.reprocess = true;
                this.output = false;
                this.state = this.outputState;
                pos = this._error(out, pos);
                return pos;
            default: {
                const lead = this.lead;
                this.lead = 0;
                let state = -1;
                if (lead === 0x28 && byte === 0x42) {
                    state = ASCII;
                }
                else if (lead === 0x28 && byte === 0x4a) {
                    state = ROMAN;
                }
                else if (lead === 0x28 && byte === 0x49) {
                    state = KATAKANA;
                }
                else if (lead === 0x24 && (byte === 0x40 || byte === 0x42)) {
                    state = LEAD;
                }
                if (state !== -1) {
                    this.state = this.outputState = state;
                    const output = this.output;
                    this.output = true;
                    if (output) {
                        pos = this._error(out, pos);
                    }
                    return pos;
                }
                this.output = false;
                this.state = this.outputState;
                pos = this._error(out, pos);
                pos = this._decodeByte(lead, out, pos);
                this.reprocess = true;
                return pos;
            }
        }
    }
    write(buf) {
        if (this.state === ASCII && buf.length >= NATIVE_ASCII_MIN_BYTES && isPlainAscii(buf)) {
            this.output = false;
            return this.backend.decodeBytes(buf, "ascii");
        }
        this.#errors = this.#replacement === "\uFFFD" ? undefined : [];
        const out = getUnits(this.backend, buf.length + 2);
        const decodeTable = this.decodeTable;
        let pos = 0;
        for (let index = 0; index < buf.length; index++) {
            const start = index;
            if (this.state === LEAD) {
                for (; index + 1 < buf.length; index += 2) {
                    const row = buf[index] - 0x21;
                    const cell = buf[index + 1] - 0x21;
                    if ((row >>> 0) > 93 || (cell >>> 0) > 93)
                        break;
                    const code = decodeTable[row * 94 + cell];
                    if (code === 0)
                        break;
                    out[pos++] = code;
                }
            }
            else if (this.state === ASCII) {
                for (; index < buf.length; index++) {
                    const byte = buf[index];
                    if (byte >= 0x80 || byte === ESC || (byte & 0xFE) === 0x0E)
                        break;
                    out[pos++] = byte;
                }
            }
            if (index > start)
                this.output = false;
            if (index === buf.length)
                break;
            pos = this._decodeByte(buf[index], out, pos);
            if (this.reprocess) {
                this.reprocess = false;
                index--;
            }
        }
        return replaceDecodeErrors(this.backend.rawCharsToResult(out, pos), this.#errors, this.#replacement);
    }
    end() {
        this.#errors = this.#replacement === "\uFFFD" ? undefined : [];
        const out = new Uint16Array(4);
        let pos = 0;
        try {
            for (;;) {
                if (this.state === TRAIL) {
                    this.state = LEAD;
                    pos = this._error(out, pos);
                }
                else if (this.state === ESCAPE_START) {
                    this.output = false;
                    this.state = this.outputState;
                    pos = this._error(out, pos);
                }
                else if (this.state === ESCAPE) {
                    const lead = this.lead;
                    this.lead = 0;
                    this.output = false;
                    this.state = this.outputState;
                    pos = this._error(out, pos);
                    pos = this._decodeByte(lead, out, pos);
                }
                else {
                    break;
                }
            }
            return pos > 0 ? replaceDecodeErrors(this.backend.rawCharsToResult(out, pos), this.#errors, this.#replacement) : undefined;
        }
        finally {
            this._reset();
        }
    }
}
export const iso2022jp = Iso2022JpCodec;
export const csiso2022jp = "iso2022jp";
