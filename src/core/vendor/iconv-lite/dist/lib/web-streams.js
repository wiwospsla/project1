class CodecTransformer {
    #codec;
    #encoding;
    constructor(codec, encoding) {
        this.#codec = codec;
        this.#encoding = encoding;
    }
    transform(chunk, controller) {
        if (this.#encoding && typeof chunk !== "string")
            chunk = `${chunk}`;
        this.#enqueue(this.#codec.write(chunk), controller);
    }
    flush(controller) {
        this.#enqueue(this.#codec.end(), controller);
    }
    #enqueue(result, controller) {
        if (result?.length)
            controller.enqueue(result);
    }
}
export function createEncodeWebStream(encoder) {
    return new TransformStream(new CodecTransformer(encoder, true));
}
export function createDecodeWebStream(decoder) {
    return new TransformStream(new CodecTransformer(decoder, false));
}
