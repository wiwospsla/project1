function isBuffer(input) {
    const tag = Object.prototype.toString.call(input);
    return tag === "[object ArrayBuffer]" || tag === "[object SharedArrayBuffer]";
}
export function toBytes(input) {
    if (ArrayBuffer.isView(input)) {
        return input.byteLength ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(0);
    }
    if (isBuffer(input)) {
        return input.byteLength ? new Uint8Array(input) : new Uint8Array(0);
    }
    throw new TypeError("iconv-lite can only decode a BufferSource (ArrayBuffer or ArrayBuffer view).");
}
export class InputDecoder {
    #decoder;
    constructor(decoder) {
        this.#decoder = decoder;
    }
    write(buf) {
        return this.#decoder.write(buf instanceof Uint8Array ? buf : toBytes(buf));
    }
    end() {
        return this.#decoder.end();
    }
}
