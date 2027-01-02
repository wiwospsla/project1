import { AbortableRandomAccessTokenizer } from './AbortableRandomAccessTokenizer.js';
import { checkBytesRead } from './validate.js';
export class BufferTokenizer extends AbortableRandomAccessTokenizer {
    /**
     * Construct BufferTokenizer
     * @param uint8Array - Uint8Array to tokenize
     * @param options Tokenizer options
     */
    constructor(uint8Array, options) {
        super(options);
        this.uint8Array = uint8Array;
        this.fileInfo = { ...options?.fileInfo, size: uint8Array.length };
    }
    async readAt(target, options) {
        const bytes2read = checkBytesRead(Math.max(0, Math.min(this.uint8Array.length - options.position, options.length)), options);
        target.set(this.uint8Array.subarray(options.position, options.position + bytes2read));
        return bytes2read;
    }
}
