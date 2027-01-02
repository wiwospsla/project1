import { EndOfStreamError, isRandomAccessTokenizer } from 'strtok3';
import * as AtomToken from './AtomToken.js';
import { Header, Mp4ContentError } from './AtomToken.js';
const maxAtomDepth = 64;
const userDataTerminatorLength = 4;
export class Atom {
    payloadLength;
    reserveAtom;
    static async readAtom(tokenizer, dataHandler, parent, remaining, reserveAtom = () => undefined, peekedHeader) {
        let depth = 0;
        for (let ancestor = parent; ancestor; ancestor = ancestor.parent) {
            if (++depth >= maxAtomDepth) {
                throw new Mp4ContentError(`MP4 atom nesting exceeds limit ${maxAtomDepth}`);
            }
        }
        // Validate boundaries before reading either header or dispatching a payload parser.
        const offset = tokenizer.position;
        remaining = Math.min(remaining, (tokenizer.fileInfo.size ?? Number.POSITIVE_INFINITY) - offset);
        if (remaining < AtomToken.Header.len) {
            throw new Mp4ContentError('Truncated atom header');
        }
        // On seekable input, advance past the header already read by the root box check.
        const cached = peekedHeader && isRandomAccessTokenizer(tokenizer) ? peekedHeader : undefined;
        if (cached && (await tokenizer.ignore(Header.len)) !== Header.len) {
            throw new EndOfStreamError();
        }
        const header = cached ?? (await tokenizer.readToken(Header));
        const extended = header.length === 1n;
        if (extended) {
            if (remaining < 16) {
                throw new Mp4ContentError('Truncated extended atom header');
            }
            header.length = await tokenizer.readToken(AtomToken.ExtendedSize);
        }
        const headerLength = extended ? 16 : 8;
        if ((extended || header.length !== 0n) && header.length < BigInt(headerLength)) {
            throw new Mp4ContentError(`Invalid atom size: ${header.length}`);
        }
        if (header.length > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new Mp4ContentError(`Atom size exceeds Number.MAX_SAFE_INTEGER: ${header.length}`);
        }
        const length = header.length === 0n ? remaining : Number(header.length);
        if (length > remaining) {
            throw new Mp4ContentError(`Atom '${header.name}' at offset ${offset} exceeds remaining bytes: ${header.length} > ${remaining}`);
        }
        const payloadLength = length - headerLength;
        reserveAtom();
        const atomBean = new Atom(header, extended, parent, payloadLength, reserveAtom);
        await atomBean.readData(tokenizer, dataHandler, payloadLength);
        return atomBean;
    }
    atomPath;
    header;
    extended;
    parent;
    constructor(header, extended, parent, payloadLength, reserveAtom = () => undefined) {
        this.payloadLength = payloadLength;
        this.reserveAtom = reserveAtom;
        this.header = header;
        this.extended = extended;
        this.parent = parent;
        this.atomPath = (this.parent ? `${this.parent.atomPath}.` : '') + this.header.name;
    }
    getHeaderLength() {
        return this.extended ? 16 : 8;
    }
    getPayloadLength() {
        return this.payloadLength;
    }
    async readAtoms(tokenizer, dataHandler, size) {
        while (size > 0) {
            if (size === Number.POSITIVE_INFINITY) {
                // An open-ended container ends only at clean EOF, before the next header.
                const header = new Uint8Array(Header.len);
                const bytesRead = await tokenizer.peekBuffer(header, { mayBeLess: true });
                if (bytesRead === 0) {
                    return;
                }
                if (bytesRead < Header.len) {
                    if (this.isUserDataTerminator(header, bytesRead)) {
                        await tokenizer.ignore(bytesRead);
                        return;
                    }
                    throw new Mp4ContentError('Truncated atom header');
                }
            }
            if (size === userDataTerminatorLength && this.header.name === 'udta') {
                const remainder = new Uint8Array(userDataTerminatorLength);
                const bytesRead = await tokenizer.peekBuffer(remainder, { mayBeLess: true });
                if (this.isUserDataTerminator(remainder, bytesRead)) {
                    await tokenizer.ignore(bytesRead);
                    return;
                }
            }
            const atomBean = await Atom.readAtom(tokenizer, dataHandler, this, size, this.reserveAtom);
            size = atomBean.header.length === 0n ? 0 : size - Number(atomBean.header.length);
        }
    }
    /** QuickTime: the user data list may end with a 32-bit zero */
    isUserDataTerminator(remainder, length) {
        return (this.header.name === 'udta' &&
            length === userDataTerminatorLength &&
            remainder.subarray(0, length).every(byte => byte === 0));
    }
    async readData(tokenizer, dataHandler, remaining) {
        switch (this.header.name) {
            // "Container" atoms, contains nested atoms
            case 'moov': // The Movie Atom: contains other atoms
            case 'udta': // User defined atom
            case 'mdia': // Media atom
            case 'minf': // Media Information Atom
            case 'stbl': // The Sample Table Atom
            case '<id>':
            case 'ilst':
            case 'tref':
            case 'mvex':
            case 'moof':
                return this.readAtoms(tokenizer, dataHandler, remaining);
            case 'meta': {
                // Metadata Atom, ref: https://developer.apple.com/library/content/documentation/QuickTime/QTFF/Metadata/Metadata.html#//apple_ref/doc/uid/TP40000939-CH1-SW8
                if (remaining < 8) {
                    throw new Mp4ContentError('Truncated meta atom');
                }
                // meta has 4 bytes of padding, ignore
                const peekHeader = await tokenizer.peekToken(Header);
                const paddingLength = peekHeader.name === 'hdlr' ? 0 : 4;
                await tokenizer.ignore(paddingLength);
                return this.readAtoms(tokenizer, dataHandler, remaining - paddingLength);
            }
            default:
                return dataHandler(this, remaining);
        }
    }
}
