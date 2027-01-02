import CoreIconv from "./iconv.js";
import createStreams from "./streams.js";
import getEncodings from "../encodings/index.js";
import * as stream from "node:stream";
export default class NodeIconv extends CoreIconv {
    constructor(backend, encodings = getEncodings) {
        super(backend, encodings);
        const streams = createStreams(stream);
        this.IconvLiteEncoderStream = streams.IconvLiteEncoderStream;
        this.IconvLiteDecoderStream = streams.IconvLiteDecoderStream;
        this.supportsStreams = true;
        for (const method of ["encodeStream", "decodeStream"]) {
            Object.assign(this, { [method]: this[method].bind(this) });
        }
    }
    encodeStream(encoding, options) {
        return new this.IconvLiteEncoderStream(this.getEncoder(encoding, options), options, this);
    }
    decodeStream(encoding, options) {
        return new this.IconvLiteDecoderStream(this.getDecoder(encoding, options), options);
    }
}
