import Converter from "./conversion.js";
import EncodingRegistry from "./encoding-registry.js";
const MAX_CACHED_LABELS = 256;
export default class Iconv extends Converter {
    #backend;
    #getEncodings;
    #labelKeys = new Map();
    #labelRegistry = null;
    #resolvedKey = "";
    constructor(backend, getEncodings) {
        super();
        this.encodings = null;
        this.#getEncodings = getEncodings;
        this._codecDataCache = Object.create(null);
        for (const method of [
            "encode", "decode", "encodingExists", "getEncodings", "addEncoding", "getCodec",
            "getEncoder", "getDecoder", "encodeWebStream", "decodeWebStream", "setBackend"
        ]) {
            Object.assign(this, { [method]: this[method].bind(this) });
        }
        if (backend !== undefined)
            this.setBackend(backend);
    }
    get backend() {
        if (this.#backend === undefined)
            throw new Error("iconv-lite backend is not set. Please use iconv.setBackend().");
        return this.#backend;
    }
    set backend(backend) {
        this.#backend = backend;
    }
    encodingExists(enc) {
        try {
            this.getCodec(enc);
            return true;
        }
        catch (e) {
            return false;
        }
    }
    getEncodings() {
        const registry = this.encodings ??= this.#getEncodings();
        return Object.keys(registry).filter(name => name[0] !== "_" && typeof registry[name] !== "string").sort();
    }
    addEncoding(definitions, options) {
        const registry = this.encodings || this.#getEncodings();
        const next = EncodingRegistry.extend(registry, definitions, options);
        this.encodings = next;
        if (next !== registry)
            this._codecDataCache = Object.create(null);
    }
    getCodec(encoding) {
        if (typeof encoding === "string" && this.encodings === this.#labelRegistry) {
            const key = this.#labelKeys.get(encoding);
            const codec = key === undefined ? undefined : this._codecDataCache[key];
            if (codec)
                return codec;
        }
        const codec = this.#resolveCodec(encoding);
        if (typeof encoding === "string") {
            if (this.#labelRegistry !== this.encodings) {
                this.#labelKeys.clear();
                this.#labelRegistry = this.encodings;
            }
            if (this.#labelKeys.size < MAX_CACHED_LABELS)
                this.#labelKeys.set(encoding, this.#resolvedKey);
        }
        return codec;
    }
    #resolveCodec(encoding) {
        if (!this.encodings) {
            this.encodings = this.#getEncodings();
        }
        this.#resolvedKey = this.resolveCodec(this.encodings, this._codecDataCache, encoding);
        return this._codecDataCache[this.#resolvedKey];
    }
    setBackend(backend) {
        this.#backend = backend;
        this._codecDataCache = Object.create(null);
    }
}
