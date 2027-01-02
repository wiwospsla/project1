import { canonicalizeEncoding } from "./utils.js";
import { PrependBOM, StripBOM } from "./bom-handling.js";
import { FatalDecoder } from "./fatal-decoder.js";
import { InputDecoder, toBytes } from "./decoder-input.js";
import { createEncodeWebStream, createDecodeWebStream } from "./web-streams.js";
export default class Converter {
    resolveCodec(definitions, cache, encoding) {
        let enc = canonicalizeEncoding(encoding);
        if (cache[enc])
            return enc;
        let codecOptions = {};
        const seen = new Set();
        let optionsName;
        while (true) {
            if (seen.has(enc))
                throw new Error("Encoding alias cycle: " + enc);
            seen.add(enc);
            if (optionsName === undefined && cache[enc])
                return enc;
            const codecDef = definitions[enc];
            switch (typeof codecDef) {
                case "string":
                    enc = codecDef;
                    break;
                case "object":
                    if (!codecDef)
                        throw new Error("Invalid encoding definition: " + enc);
                    if (optionsName === undefined)
                        optionsName = enc;
                    codecOptions = { ...codecDef, ...codecOptions };
                    enc = codecDef.type;
                    break;
                case "function": {
                    const Codec = codecDef;
                    codecOptions.encodingName = optionsName === undefined ? enc : optionsName;
                    const codec = new Codec(codecOptions, this);
                    if ((!("createEncoder" in codec && typeof codec.createEncoder === "function") && !("encoder" in codec && typeof codec.encoder === "function")) ||
                        (!("createDecoder" in codec && typeof codec.createDecoder === "function") && !("decoder" in codec && typeof codec.decoder === "function"))) {
                        throw new TypeError("Codec must provide encoder and decoder factories or constructors: " + enc);
                    }
                    cache[codecOptions.encodingName] = codec;
                    return codecOptions.encodingName;
                }
                default:
                    throw new RangeError("Encoding not recognized: '" + encoding + "' (searched as: '" + enc + "')");
            }
        }
    }
    encode(str, encoding, options) {
        if (typeof str !== "string") {
            throw new TypeError("iconv-lite can only encode() strings.");
        }
        const encoder = this.getEncoder(encoding, options);
        if (encoder.encode)
            return encoder.encode(str);
        const res = encoder.write(str);
        if (res === null)
            return null;
        const trail = encoder.end();
        if (trail === null)
            return null;
        return (trail && trail.length > 0) ? this.backend.concatByteResults([res, trail]) : res;
    }
    decode(buf, encoding, options) {
        if (typeof buf === "string") {
            throw new TypeError("iconv-lite can't decode() strings. Please pass Buffer or Uint8Array instead.");
        }
        const bytes = buf instanceof Uint8Array ? buf : toBytes(buf);
        const decoder = this.#createDecoder(this.getCodec(encoding), options);
        if (decoder.decode)
            return decoder.decode(bytes);
        const res = decoder.write(bytes);
        const trail = decoder.end();
        return trail ? (res + trail) : res;
    }
    getEncoder(encoding, options) {
        if (options?.invalidCharHandler !== undefined && typeof options.invalidCharHandler !== "function") {
            throw new TypeError("invalidCharHandler must be a function");
        }
        const codec = this.getCodec(encoding);
        let encoder;
        if ("createEncoder" in codec && codec.createEncoder) {
            encoder = codec.createEncoder(options, this);
        }
        else {
            const Encoder = codec.encoder;
            encoder = new Encoder(options, codec, this.backend);
        }
        if (codec.bomAware && options && options.addBOM) {
            encoder = new PrependBOM(encoder);
        }
        return encoder;
    }
    getDecoder(encoding, options) {
        const codec = this.getCodec(encoding);
        if (!options?.fatal)
            return new InputDecoder(this.#createDecoder(codec, options));
        const captured = { ...options };
        return new InputDecoder(new FatalDecoder(() => this.#createDecoder(codec, captured)));
    }
    #createDecoder(codec, options) {
        let decoder;
        if ("createDecoder" in codec && codec.createDecoder) {
            decoder = codec.createDecoder(options, this);
        }
        else {
            const Decoder = codec.decoder;
            decoder = new Decoder(options, codec, this.backend);
        }
        if (codec.bomAware && !(options && options.stripBOM === false)) {
            decoder = new StripBOM(decoder, options);
        }
        return decoder;
    }
    get supportsWebStreams() {
        return typeof TransformStream === "function";
    }
    encodeWebStream(encoding, options) {
        this.#checkWebStreams();
        return createEncodeWebStream(this.getEncoder(encoding, options));
    }
    decodeWebStream(encoding, options) {
        this.#checkWebStreams();
        return createDecodeWebStream(this.getDecoder(encoding, options));
    }
    #checkWebStreams() {
        if (!this.supportsWebStreams)
            throw new Error("iconv-lite Web Streams require a global TransformStream implementation.");
    }
}
if ("Ā".charCodeAt(0) !== 0x100) {
    console.error("iconv-lite warning: js files use non-utf8 encoding. See https://github.com/pillarjs/iconv-lite/blob/HEAD/docs/working-with-encodings.md#serve-bundles-as-utf-8 for more info.");
}
