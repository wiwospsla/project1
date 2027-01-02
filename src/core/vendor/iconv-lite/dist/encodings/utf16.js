import { TextEncoderWithHandler, LONE_SURROGATES } from "../lib/encoding-handler.js";
class Utf16LECodec {
    createEncoder(options, iconv) {
        return createEncoder(true, options, iconv);
    }
    createDecoder(options, iconv) {
        return new Utf16EndianDecoder("utf-16le", options, iconv.backend);
    }
    get bomAware() { return true; }
}
class Utf16BECodec {
    createEncoder(options, iconv) {
        return createEncoder(false, options, iconv);
    }
    createDecoder(options, iconv) {
        return new Utf16EndianDecoder("utf-16be", options, iconv.backend);
    }
    get bomAware() { return true; }
}
function createEncoder(isLE, options, iconv) {
    const encoder = new Utf16EndianEncoder(iconv.backend, isLE);
    return typeof options?.invalidCharHandler === "function"
        ? new TextEncoderWithHandler(encoder, iconv.backend, options.invalidCharHandler, isLE ? "utf16le" : "utf16be", LONE_SURROGATES, "\uFFFD")
        : encoder;
}
const UNIT_VIEW_MIN_LENGTH = 65;
class Utf16EndianEncoder {
    constructor(backend, isLE) {
        this.backend = backend;
        this.isLE = isLE;
        this.highSurrogate = "";
    }
    write(str) {
        if (this.highSurrogate) {
            str = this.highSurrogate + str;
            this.highSurrogate = "";
        }
        if ((str.charCodeAt(str.length - 1) & 0xFC00) === 0xD800) {
            this.highSurrogate = str[str.length - 1];
            str = str.slice(0, -1);
        }
        str = str.toWellFormed();
        if (this.backend.encodeUtf16)
            return this.backend.encodeUtf16(str, !this.isLE);
        const length = str.length;
        const isLE = this.isLE;
        const bytes = this.backend.allocBytes(length * 2);
        if (length < UNIT_VIEW_MIN_LENGTH) {
            for (let i = 0, pos = 0; i < length; i++, pos += 2) {
                const char = str.charCodeAt(i);
                bytes[isLE ? pos : pos + 1] = char;
                bytes[isLE ? pos + 1 : pos] = char >> 8;
            }
        }
        else {
            const chars = new Uint16Array(bytes.buffer, bytes.byteOffset, length);
            if (isLE) {
                for (let i = 0; i < length; i++)
                    chars[i] = str.charCodeAt(i);
            }
            else {
                for (let i = 0; i < length; i++) {
                    const char = str.charCodeAt(i);
                    chars[i] = (char << 8) | (char >> 8);
                }
            }
        }
        return this.backend.bytesToResult(bytes, bytes.length);
    }
    end() {
        if (!this.highSurrogate)
            return;
        this.highSurrogate = "";
        return this.write("\uFFFD");
    }
}
class Utf16EndianDecoder {
    constructor(label, options, backend) {
        this.label = label;
        this.bigEndian = label === "utf-16be";
        this.fatal = !!(options && options.fatal);
        this.backend = backend;
        this.decoder = null;
        this.clean = true;
        this.odd = 0;
    }
    write(buf) {
        if (this.clean && (buf.length & 1) === 0) {
            if (!this.backend.decodeUtf16) {
                const last = buf[buf.length - (this.bigEndian ? 2 : 1)];
                return (last & 0xFC) === 0xD8 ? this.#decodeStream(buf) : decodeComplete(buf, this.bigEndian, this.fatal);
            }
            const str = this.backend.decodeUtf16(buf, this.bigEndian);
            if (str.isWellFormed())
                return str;
            if (!this.fatal) {
                if ((str.charCodeAt(str.length - 1) & 0xFC00) !== 0xD800)
                    return str.toWellFormed();
                return str.slice(0, -1).toWellFormed() + this.#decodeStream(buf.subarray(buf.length - 2));
            }
        }
        return this.#decodeStream(buf);
    }
    #decodeStream(buf) {
        const decoder = this.decoder ??= new TextDecoder(this.label, { ignoreBOM: true, fatal: this.fatal });
        this.clean = false;
        const res = decoder.decode(buf, { stream: true });
        this.odd ^= buf.length & 1;
        if (this.odd === 0 && buf.length >= 2) {
            const last = this.bigEndian ? buf[buf.length - 2] : buf[buf.length - 1];
            this.clean = (last & 0xFC) !== 0xD8;
        }
        return res;
    }
    end() {
        if (this.clean)
            return undefined;
        this.odd = 0;
        this.clean = true;
        const res = this.decoder.decode();
        return res.length > 0 ? res : undefined;
    }
}
const SHARED_DECODER_MAX_BYTES = 0x1000000;
const sharedDecoders = [];
let sharedDecoderBytes = 0;
function decodeComplete(buf, bigEndian, fatal) {
    sharedDecoderBytes += buf.length;
    if (sharedDecoderBytes > SHARED_DECODER_MAX_BYTES) {
        sharedDecoders.length = 0;
        sharedDecoderBytes = buf.length;
    }
    const index = (bigEndian ? 2 : 0) + (fatal ? 1 : 0);
    const decoder = sharedDecoders[index] ??= new TextDecoder(bigEndian ? "utf-16be" : "utf-16le", { ignoreBOM: true, fatal });
    return decoder.decode(buf);
}
class Utf16Codec {
    createEncoder(options, iconv) {
        const { addBOM = true } = options || {};
        return iconv.getEncoder("utf-16le", { ...options, addBOM });
    }
    createDecoder(options, iconv) {
        return iconv.getDecoder(options?.defaultEncoding || "utf-16le", options);
    }
}
export const utf16le = Utf16LECodec;
export const ucs2 = "utf16le";
export const unicode = "utf16le";
export const csunicode = "utf16le";
export const iso10646ucs2 = "utf16le";
export const unicodefeff = "utf16le";
export const utf16be = Utf16BECodec;
export const unicodefffe = "utf16be";
export const utf16 = Utf16Codec;
