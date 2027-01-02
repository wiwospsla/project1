export class FatalDecoder {
    #create;
    #decoder;
    constructor(create) {
        this.#create = create;
        this.#decoder = create();
    }
    write(buf) {
        try {
            return this.#decoder.write(buf);
        }
        catch (e) {
            this.#decoder = this.#create();
            throw e;
        }
    }
    end() {
        try {
            return this.#decoder.end();
        }
        catch (e) {
            this.#decoder = this.#create();
            throw e;
        }
    }
}
