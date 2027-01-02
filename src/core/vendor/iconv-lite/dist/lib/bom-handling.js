const BOMChar = "\uFEFF";
export const BOM_BYTES = Symbol("bomBytes");
export class PrependBOM {
    constructor(encoder) {
        this.encoder = encoder;
        this.addBOM = true;
    }
    write(str) {
        const res = this.addBOM && this.encoder.writeWithBOM
            ? this.encoder.writeWithBOM(str)
            : this.encoder.write(this.addBOM ? BOMChar + str : str);
        if (res !== null)
            this.addBOM = false;
        return res;
    }
    end() {
        return this.encoder.end();
    }
}
export class StripBOM {
    #bomOffset = 0;
    constructor(decoder, options) {
        this.decoder = decoder;
        this.pass = false;
        this.options = options || {};
    }
    write(buf) {
        let res = this.decoder.write(buf);
        if (this.pass) {
            return res;
        }
        const bom = this.decoder[BOM_BYTES];
        if (bom) {
            for (let i = 0; i < buf.length && this.#bomOffset < bom.length; i++) {
                if (buf[i] !== bom[this.#bomOffset]) {
                    this.pass = true;
                    return res;
                }
                this.#bomOffset++;
            }
        }
        if (!res) {
            return res;
        }
        if (res[0] === BOMChar) {
            res = res.slice(1);
            if (typeof this.options.stripBOM === "function") {
                this.options.stripBOM();
            }
        }
        this.pass = true;
        return res;
    }
    end() {
        this.pass = false;
        this.#bomOffset = 0;
        return this.decoder.end();
    }
}
