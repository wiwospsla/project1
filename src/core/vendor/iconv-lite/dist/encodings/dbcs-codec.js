var _a;
import { EncodingHandler, EncodingBuffer, getDefaultCharByte } from "../lib/encoding-handler.js";
import { getDefaultCharUnicode, replaceDecodeErrors, asciiPrefixLength, getUnits, NATIVE_ASCII_MIN_BYTES } from "../lib/decoding.js";
import { encodeAscii, writeCodes, NATIVE_UNITS_LENGTH } from "../lib/encoding.js";
import { forEachVlqRun } from "./vlq-runs.js";
const UNASSIGNED = -1;
const GB18030_CODE = -2;
const SEQ_START = -10;
const NODE_START = -1000;
const DEF_CHAR = -1;
const GB18030_GAP_START = 39420;
const GB18030_SUPPLEMENTARY_START = 189000;
const GB18030_MAX_POINTER = 1237575;
function unassignedNode() { return new Array(0x100).fill(UNASSIGNED); }
function writeCode(buf, j, code, defaultCharByte) {
    if (code === UNASSIGNED)
        code = defaultCharByte;
    if (code >= 0x1000000)
        buf[j++] = code >>> 24;
    if (code >= 0x10000)
        buf[j++] = (code >>> 16) & 0xFF;
    if (code >= 0x100)
        buf[j++] = (code >>> 8) & 0xFF;
    buf[j++] = code & 0xFF;
    return j;
}
class DBCSCodec {
    #options;
    #legacyCodec;
    constructor(codecOptions, iconv) {
        this.#options = codecOptions;
        this.encodingName = codecOptions.encodingName;
        if (!codecOptions.table) {
            throw new Error("Encoding '" + this.encodingName + "' has no data.");
        }
        const mappingTable = codecOptions.table();
        this.decodeTables = [];
        this.decodeTables[0] = unassignedNode();
        this.decodeTableSeq = [];
        this._addMappingTable(mappingTable);
        const extraCodes = [];
        for (const row of codecOptions.extraChars || []) {
            const end = this._addDecodeChunk(row);
            for (let code = parseInt(row[0], 16); (code & 0xFF) < end; code++)
                extraCodes.push(code);
        }
        for (const [from, to] of codecOptions.leadBytes || []) {
            for (let lead = from; lead <= to; lead++)
                this._getDecodeTrieNode(lead << 8);
        }
        this.gb18030TableMin = Infinity;
        this.gb18030TableMax = -Infinity;
        const gb18030Ranges = codecOptions.gb18030 ?? (codecOptions.encodeLegacyChars ? codecOptions.gb18030Decode : undefined);
        if (typeof gb18030Ranges === "function") {
            this.gb18030 = gb18030Ranges();
            this.gb18030EncoderTable = codecOptions.gb18030EncoderTable;
            for (const code in this.gb18030EncoderTable) {
                this.gb18030TableMin = Math.min(this.gb18030TableMin, Number(code));
                this.gb18030TableMax = Math.max(this.gb18030TableMax, Number(code));
            }
        }
        this.gb18030Decode = typeof codecOptions.gb18030Decode === "function"
            ? codecOptions.gb18030Decode()
            : this.gb18030;
        if (this.gb18030Decode) {
            const commonThirdByteNodeIdx = this.decodeTables.length;
            this.decodeTables.push(unassignedNode());
            const commonFourthByteNodeIdx = this.decodeTables.length;
            this.decodeTables.push(unassignedNode());
            const firstByteNode = this.decodeTables[0];
            for (let i = 0x81; i <= 0xFE; i++) {
                const secondByteNode = this.decodeTables[NODE_START - firstByteNode[i]];
                for (let j = 0x30; j <= 0x39; j++) {
                    if (secondByteNode[j] === UNASSIGNED) {
                        secondByteNode[j] = NODE_START - commonThirdByteNodeIdx;
                    }
                    else if (secondByteNode[j] > NODE_START) {
                        throw new Error("gb18030 decode tables conflict at byte 2");
                    }
                    const thirdByteNode = this.decodeTables[NODE_START - secondByteNode[j]];
                    for (let k = 0x81; k <= 0xFE; k++) {
                        if (thirdByteNode[k] === UNASSIGNED) {
                            thirdByteNode[k] = NODE_START - commonFourthByteNodeIdx;
                        }
                        else if (thirdByteNode[k] === NODE_START - commonFourthByteNodeIdx) {
                            continue;
                        }
                        else if (thirdByteNode[k] > NODE_START) {
                            throw new Error("gb18030 decode tables conflict at byte 3");
                        }
                        const fourthByteNode = this.decodeTables[NODE_START - thirdByteNode[k]];
                        for (let l = 0x30; l <= 0x39; l++) {
                            if (fourthByteNode[l] === UNASSIGNED) {
                                fourthByteNode[l] = GB18030_CODE;
                            }
                        }
                    }
                }
            }
        }
        this.encodeTable = [];
        this.encodeTableSeq = [];
        this._seqFirstChars = [];
        const skipEncodeChars = {};
        if (codecOptions.encodeSkipVals) {
            for (let i = 0; i < codecOptions.encodeSkipVals.length; i++) {
                const val = codecOptions.encodeSkipVals[i];
                if (typeof val === "number") {
                    skipEncodeChars[val] = val <= 0xFFFF || !codecOptions.encodeLegacyChars;
                }
                else {
                    for (let j = val.from; j <= val.to; j++) {
                        skipEncodeChars[j] = true;
                    }
                }
            }
        }
        for (const code of extraCodes)
            skipEncodeChars[code] = false;
        this._fillEncodeTable(0, 0, skipEncodeChars);
        if (codecOptions.encodeAdd) {
            for (const uChar in codecOptions.encodeAdd) {
                if (Object.prototype.hasOwnProperty.call(codecOptions.encodeAdd, uChar)) {
                    this._setEncodeChar(uChar.charCodeAt(0), codecOptions.encodeAdd[uChar]);
                }
            }
        }
        if (codecOptions.encodeLegacyChars)
            this._addLegacyChars(skipEncodeChars);
        this._setSequenceFallbacks();
        this.asciiCompatible = true;
        for (let code = 0; code < 0x80; code++) {
            if (this.encodeTable[0]?.[code] !== code || this.decodeTables[0][code] !== code) {
                this.asciiCompatible = false;
                break;
            }
        }
        this.decodeTable = new Int32Array(this.decodeTables.length << 8);
        for (let idx = 0; idx < this.decodeTables.length; idx++)
            this.decodeTable.set(this.decodeTables[idx], idx << 8);
        this.decodeTables = [];
        this.encodeSimple = new Uint16Array(0x10000);
        for (let high = 0; high < 0x100; high++) {
            const bucket = this.encodeTable[high];
            if (bucket === undefined || (high >= 0xD8 && high < 0xE0))
                continue;
            for (let low = 0; low < 0x100; low++) {
                const code = bucket[low];
                if (code > 0 && code <= 0xFFFF)
                    this.encodeSimple[(high << 8) | low] = code;
            }
        }
    }
    createEncoder(options, iconv) {
        const defaultCharByte = getDefaultCharByte(options);
        const codec = options?.encodeLegacyChars && this.#options.encodeSkipVals ? this.#getLegacyCodec(iconv) : this;
        return typeof options?.invalidCharHandler === "function"
            ? new DBCSHandlerEncoder(codec, iconv.backend, options.invalidCharHandler, defaultCharByte)
            : new DBCSEncoder(codec, iconv.backend, defaultCharByte);
    }
    createDecoder(options, iconv) { return new DBCSDecoder(this, iconv.backend, options); }
    #getLegacyCodec(iconv) {
        const Codec = this.constructor;
        return (this.#legacyCodec ??= new Codec({ ...this.#options, encodeLegacyChars: true }, iconv));
    }
    _getDecodeTrieNode(addr) {
        const bytes = [];
        for (; addr > 0; addr >>>= 8) {
            bytes.push(addr & 0xFF);
        }
        if (bytes.length === 0) {
            bytes.push(0);
        }
        let node = this.decodeTables[0];
        for (let i = bytes.length - 1; i > 0; i--) {
            const val = node[bytes[i]];
            if (val === UNASSIGNED) {
                node[bytes[i]] = NODE_START - this.decodeTables.length;
                this.decodeTables.push(node = unassignedNode());
            }
            else if (val <= NODE_START) {
                node = this.decodeTables[NODE_START - val];
            }
            else {
                throw new Error("Overwrite byte in " + this.encodingName + ", addr: " + addr.toString(16));
            }
        }
        return node;
    }
    _addMappingTable(table) {
        if (typeof table === "string") {
            forEachVlqRun(table, this._addVlqRun.bind(this));
        }
        else if (typeof table === "function") {
            table(this._addVlqRun.bind(this));
        }
        else if (typeof table[0] === "string" && /^[0-9a-f]+$/i.test(table[0])) {
            this._addDecodeChunk(table);
        }
        else {
            for (const part of table)
                this._addMappingTable(part);
        }
    }
    _addVlqRun(dbcs, uCode, length) {
        while (length > 0) {
            if ((dbcs & ~0xFF) !== this._vlqRunBlockAddr) {
                this._vlqRunNode = this._getDecodeTrieNode(dbcs);
                this._vlqRunBlockAddr = dbcs & ~0xFF;
            }
            const node = this._vlqRunNode;
            const offset = dbcs & 0xFF;
            const count = Math.min(length, 0x100 - offset);
            for (let i = 0; i < count; i++) {
                node[offset + i] = uCode + i;
            }
            dbcs += count;
            uCode += count;
            length -= count;
        }
    }
    _addDecodeChunk(chunk) {
        let curAddr = parseInt(chunk[0], 16);
        const writeTable = this._getDecodeTrieNode(curAddr);
        curAddr = curAddr & 0xFF;
        for (let k = 1; k < chunk.length; k++) {
            const part = chunk[k];
            if (typeof part === "string") {
                for (let l = 0; l < part.length;) {
                    const code = part.charCodeAt(l++);
                    if (code >= 0xD800 && code < 0xDC00) {
                        const codeTrail = part.charCodeAt(l++);
                        if (codeTrail >= 0xDC00 && codeTrail < 0xE000) {
                            writeTable[curAddr++] = 0x10000 + (code - 0xD800) * 0x400 + (codeTrail - 0xDC00);
                        }
                        else {
                            throw new Error("Incorrect surrogate pair in " + this.encodingName + " at chunk " + chunk[0]);
                        }
                    }
                    else if (code > 0x0FF0 && code <= 0x0FFF) {
                        const len = 0xFFF - code + 2;
                        const seq = [];
                        for (let m = 0; m < len; m++) {
                            seq.push(part.charCodeAt(l++));
                        }
                        writeTable[curAddr++] = SEQ_START - this.decodeTableSeq.length;
                        this.decodeTableSeq.push(seq);
                    }
                    else {
                        writeTable[curAddr++] = code;
                    }
                }
            }
            else if (typeof part === "number") {
                let charCode = writeTable[curAddr - 1] + 1;
                for (let l = 0; l < part; l++) {
                    writeTable[curAddr++] = charCode++;
                }
            }
            else {
                throw new Error("Incorrect type '" + typeof part + "' given in " + this.encodingName + " at chunk " + chunk[0]);
            }
        }
        if (curAddr > 0xFF) {
            throw new Error("Incorrect chunk in " + this.encodingName + " at addr " + chunk[0] + ": too long" + curAddr);
        }
        return curAddr;
    }
    _getEncodeBucket(uCode) {
        const high = uCode >> 8;
        if (this.encodeTable[high] === undefined) {
            this.encodeTable[high] = unassignedNode();
        }
        return this.encodeTable[high];
    }
    _setEncodeChar(uCode, dbcsCode) {
        const bucket = this._getEncodeBucket(uCode);
        const low = uCode & 0xFF;
        if (bucket[low] <= SEQ_START) {
            this.encodeTableSeq[SEQ_START - bucket[low]][DEF_CHAR] = dbcsCode;
        }
        else if (bucket[low] === UNASSIGNED) {
            bucket[low] = dbcsCode;
        }
    }
    _setEncodeSequence(seq, dbcsCode) {
        let uCode = seq[0];
        const bucket = this._getEncodeBucket(uCode);
        const low = uCode & 0xFF;
        let node;
        if (bucket[low] <= SEQ_START) {
            node = this.encodeTableSeq[SEQ_START - bucket[low]];
        }
        else {
            node = {};
            if (bucket[low] !== UNASSIGNED)
                node[DEF_CHAR] = bucket[low];
            bucket[low] = SEQ_START - this.encodeTableSeq.length;
            this.encodeTableSeq.push(node);
            this._seqFirstChars.push(uCode);
        }
        for (let j = 1; j < seq.length - 1; j++) {
            const oldVal = node[seq[j]];
            if (typeof oldVal === "object") {
                node = oldVal;
            }
            else {
                node = node[seq[j]] = {};
                if (oldVal !== undefined) {
                    node[DEF_CHAR] = oldVal;
                }
            }
        }
        uCode = seq[seq.length - 1];
        const leaf = node[uCode];
        if (typeof leaf === "object")
            leaf[DEF_CHAR] = dbcsCode;
        else
            node[uCode] = dbcsCode;
    }
    _ownCode(uCode) {
        const code = this.encodeTable[uCode >> 8]?.[uCode & 0xFF] ?? UNASSIGNED;
        if (code > SEQ_START)
            return code;
        const def = this.encodeTableSeq[SEQ_START - code][DEF_CHAR];
        return typeof def === "number" ? def : UNASSIGNED;
    }
    _addLegacyChars(skipEncodeChars) {
        for (const key in skipEncodeChars) {
            const code = Number(key);
            const value = skipEncodeChars[key] ? this.decodeTables[NODE_START - this.decodeTables[0][code >> 8]]?.[code & 0xFF] : undefined;
            if (value === undefined)
                continue;
            if (value >= 0) {
                if (this._ownCode(value) === UNASSIGNED)
                    this._setEncodeChar(value, code);
            }
            else if (value <= SEQ_START && value > NODE_START) {
                this._setEncodeSequence(this.decodeTableSeq[SEQ_START - value], code);
            }
        }
    }
    _setSequenceFallbacks() {
        this.maxSeqLength = 0;
        const visit = (node, prefix) => {
            this.maxSeqLength = Math.max(this.maxSeqLength, prefix.length + 1);
            node[DEF_CHAR] ??= prefix.map(this._ownCode, this);
            for (const key of Object.keys(node)) {
                const child = node[Number(key)];
                if (key !== "-1" && typeof child === "object" && !Array.isArray(child))
                    visit(child, [...prefix, Number(key)]);
            }
        };
        for (let idx = 0; idx < this.encodeTableSeq.length; idx++)
            visit(this.encodeTableSeq[idx], [this._seqFirstChars[idx]]);
    }
    _fillEncodeTable(nodeIdx, prefix, skipEncodeChars) {
        const node = this.decodeTables[nodeIdx];
        let hasValues = false;
        const subNodeEmpty = {};
        for (let i = 0; i < 0x100; i++) {
            const uCode = node[i];
            const mbCode = prefix + i;
            if (skipEncodeChars[mbCode]) {
                continue;
            }
            if (uCode >= 0) {
                this._setEncodeChar(uCode, mbCode);
                hasValues = true;
            }
            else if (uCode <= NODE_START) {
                const subNodeIdx = NODE_START - uCode;
                if (!subNodeEmpty[subNodeIdx]) {
                    const newPrefix = (mbCode << 8) >>> 0;
                    if (this._fillEncodeTable(subNodeIdx, newPrefix, skipEncodeChars)) {
                        hasValues = true;
                    }
                    else {
                        subNodeEmpty[subNodeIdx] = true;
                    }
                }
            }
            else if (uCode <= SEQ_START) {
                this._setEncodeSequence(this.decodeTableSeq[SEQ_START - uCode], mbCode);
                hasValues = true;
            }
        }
        return hasValues;
    }
}
_a = DBCSCodec;
class DBCSEncoder {
    #defaultCharByte;
    constructor(codec, backend, defaultCharByte) {
        this.asciiCompatible = codec.asciiCompatible;
        this.backend = backend;
        this.leadSurrogate = -1;
        this.seqObj = undefined;
        this.encodeTable = codec.encodeTable;
        this.encodeSimple = codec.encodeSimple;
        this.encodeTableSeq = codec.encodeTableSeq;
        this.maxSeqLength = codec.maxSeqLength;
        this.#defaultCharByte = defaultCharByte;
        this.gb18030 = codec.gb18030;
        this.gb18030EncoderTable = codec.gb18030EncoderTable;
        this.gb18030TableMin = codec.gb18030TableMin;
        this.gb18030TableMax = codec.gb18030TableMax;
    }
    write(str) {
        if (this.asciiCompatible && this.leadSurrogate === -1 && this.seqObj === undefined) {
            const ascii = encodeAscii(this.backend, str);
            if (ascii)
                return ascii;
            const nonAscii = str.length > 64 ? str.search(/[\u0080-\uFFFF]/) : 0;
            if (nonAscii >= 64) {
                const prefix = this.backend.encodeString(str.slice(0, nonAscii), "utf8");
                return this.backend.concatByteResults([prefix, this.write(str.slice(nonAscii))]);
            }
        }
        const pendingChars = (this.leadSurrogate === -1 ? 0 : 1) + (this.seqObj === undefined ? 0 : this.maxSeqLength);
        const maxLength = (str.length + pendingChars) * (this.gb18030 ? 4 : 3);
        const newBuf = this.backend.allocScratch?.(maxLength) ?? this.backend.allocBytes(maxLength);
        let leadSurrogate = this.leadSurrogate;
        let seqObj = this.seqObj;
        let nextChar = -1;
        let i = 0;
        let j = 0;
        const encodeSimple = this.encodeSimple;
        const native = str.length >= NATIVE_UNITS_LENGTH && this.backend.readUnits !== undefined;
        let units;
        let unitsStart = 0;
        let unitsEnd = 0;
        while (true) {
            if (nextChar === -1 && leadSurrogate === -1 && seqObj === undefined && encodeSimple[str.charCodeAt(i) | 0] !== 0) {
                while (i < str.length) {
                    let end = str.length;
                    if (native) {
                        if (i >= unitsEnd) {
                            units = this.backend.readUnits(str, i);
                            unitsStart = i;
                            unitsEnd = Math.min(end, i + units.length);
                        }
                        end = unitsEnd;
                        for (; i + 3 < end; i += 4) {
                            const a = encodeSimple[units[i - unitsStart]];
                            const b = encodeSimple[units[i + 1 - unitsStart]];
                            const c = encodeSimple[units[i + 2 - unitsStart]];
                            const d = encodeSimple[units[i + 3 - unitsStart]];
                            if (a === 0 || b === 0 || c === 0 || d === 0)
                                break;
                            j = writeCodes(newBuf, j, a, b, c, d);
                        }
                    }
                    else {
                        for (; i + 3 < end; i += 4) {
                            const a = encodeSimple[str.charCodeAt(i)];
                            const b = encodeSimple[str.charCodeAt(i + 1)];
                            const c = encodeSimple[str.charCodeAt(i + 2)];
                            const d = encodeSimple[str.charCodeAt(i + 3)];
                            if (a === 0 || b === 0 || c === 0 || d === 0)
                                break;
                            j = writeCodes(newBuf, j, a, b, c, d);
                        }
                    }
                    for (; i < end; i++) {
                        const code = encodeSimple[str.charCodeAt(i)];
                        if (code === 0)
                            break;
                        if (code > 0xFF)
                            newBuf[j++] = code >> 8;
                        newBuf[j++] = code;
                    }
                    if (i < end)
                        break;
                }
            }
            let uCode;
            if (nextChar === -1) {
                if (i === str.length)
                    break;
                uCode = str.charCodeAt(i++);
            }
            else {
                uCode = nextChar;
                nextChar = -1;
            }
            if (uCode >= 0xD800 && uCode < 0xE000) {
                if (uCode < 0xDC00) {
                    if (leadSurrogate === -1) {
                        leadSurrogate = uCode;
                        continue;
                    }
                    else {
                        leadSurrogate = uCode;
                        uCode = UNASSIGNED;
                    }
                }
                else {
                    if (leadSurrogate !== -1) {
                        uCode = 0x10000 + (leadSurrogate - 0xD800) * 0x400 + (uCode - 0xDC00);
                        leadSurrogate = -1;
                    }
                    else {
                        uCode = UNASSIGNED;
                    }
                }
            }
            else if (leadSurrogate !== -1) {
                nextChar = uCode;
                uCode = UNASSIGNED;
                leadSurrogate = -1;
            }
            let dbcsCode = UNASSIGNED;
            let writeReplacement = false;
            if (seqObj !== undefined) {
                const resCode = uCode === UNASSIGNED ? undefined : seqObj[uCode];
                if (typeof resCode === "object") {
                    seqObj = resCode;
                    continue;
                }
                else if (typeof resCode === "number") {
                    dbcsCode = resCode;
                }
                else {
                    let prefix = seqObj[DEF_CHAR];
                    if (typeof prefix === "object") {
                        for (let k = 0; k < prefix.length - 1; k++)
                            j = writeCode(newBuf, j, prefix[k], this.#defaultCharByte);
                        prefix = prefix[prefix.length - 1];
                    }
                    dbcsCode = prefix;
                    if (uCode === UNASSIGNED) {
                        writeReplacement = true;
                    }
                    else {
                        nextChar = uCode;
                    }
                }
                seqObj = undefined;
            }
            else if (uCode >= 0) {
                const subtable = this.encodeTable[uCode >> 8];
                if (subtable !== undefined) {
                    dbcsCode = subtable[uCode & 0xFF];
                }
                if (dbcsCode <= SEQ_START) {
                    seqObj = this.encodeTableSeq[SEQ_START - dbcsCode];
                    continue;
                }
                if (dbcsCode === UNASSIGNED && this.gb18030) {
                    const tableCode = uCode >= this.gb18030TableMin && uCode <= this.gb18030TableMax
                        ? this.gb18030EncoderTable[uCode]
                        : undefined;
                    if (tableCode !== undefined) {
                        dbcsCode = tableCode ?? UNASSIGNED;
                    }
                    else {
                        let pointer;
                        if (uCode >= 0x10000) {
                            pointer = GB18030_SUPPLEMENTARY_START + uCode - 0x10000;
                        }
                        else {
                            const idx = findIdx(this.gb18030.uChars, uCode);
                            pointer = this.gb18030.gbChars[idx] + (uCode - this.gb18030.uChars[idx]);
                        }
                        let quotient = (pointer / 12600) | 0;
                        newBuf[j++] = 0x81 + quotient;
                        pointer -= quotient * 12600;
                        quotient = (pointer / 1260) | 0;
                        newBuf[j++] = 0x30 + quotient;
                        pointer -= quotient * 1260;
                        quotient = (pointer / 10) | 0;
                        newBuf[j++] = 0x81 + quotient;
                        newBuf[j++] = 0x30 + pointer - quotient * 10;
                        continue;
                    }
                }
            }
            if (dbcsCode === UNASSIGNED) {
                dbcsCode = this.#defaultCharByte;
            }
            if (dbcsCode < 0x100) {
                newBuf[j++] = dbcsCode;
            }
            else if (dbcsCode < 0x10000) {
                newBuf[j++] = dbcsCode >> 8;
                newBuf[j++] = dbcsCode & 0xFF;
            }
            else if (dbcsCode < 0x1000000) {
                newBuf[j++] = dbcsCode >> 16;
                newBuf[j++] = (dbcsCode >> 8) & 0xFF;
                newBuf[j++] = dbcsCode & 0xFF;
            }
            else {
                newBuf[j++] = dbcsCode >>> 24;
                newBuf[j++] = (dbcsCode >>> 16) & 0xFF;
                newBuf[j++] = (dbcsCode >>> 8) & 0xFF;
                newBuf[j++] = dbcsCode & 0xFF;
            }
            if (writeReplacement)
                newBuf[j++] = this.#defaultCharByte;
        }
        this.seqObj = seqObj;
        this.leadSurrogate = leadSurrogate;
        return this.backend.bytesToResult(newBuf, j);
    }
    end() {
        if (this.leadSurrogate === -1 && this.seqObj === undefined) {
            return;
        }
        const newBuf = this.backend.allocBytes(this.maxSeqLength * 4 + 1);
        let j = 0;
        if (this.seqObj) {
            const prefix = this.seqObj[DEF_CHAR];
            for (const code of typeof prefix === "number" ? [prefix] : prefix)
                j = writeCode(newBuf, j, code, this.#defaultCharByte);
            this.seqObj = undefined;
        }
        if (this.leadSurrogate !== -1) {
            newBuf[j++] = this.#defaultCharByte;
            this.leadSurrogate = -1;
        }
        return this.backend.bytesToResult(newBuf, j);
    }
    findIdx(table, val) { return findIdx(table, val); }
}
class DBCSHandlerEncoder {
    #codec;
    #backend;
    #handler;
    #defaultCharByte;
    #sequence = [];
    #node = null;
    constructor(codec, backend, callback, defaultCharByte) {
        this.#codec = codec;
        this.#backend = backend;
        this.#handler = new EncodingHandler(callback, codec.encodingName);
        this.#defaultCharByte = defaultCharByte;
    }
    #mapping(char) {
        const code = char.codePointAt(0);
        if (code >= 0xD800 && code <= 0xDFFF)
            return UNASSIGNED;
        const mapped = this.#codec.encodeTable[code >> 8]?.[code & 0xFF] ?? UNASSIGNED;
        if (mapped !== UNASSIGNED || !this.#codec.gb18030)
            return mapped;
        const tableCode = this.#codec.gb18030EncoderTable?.[code];
        if (tableCode !== undefined)
            return tableCode ?? UNASSIGNED;
        const ranges = this.#codec.gb18030;
        const index = findIdx(ranges.uChars, code);
        const pointer = ranges.gbChars[index] + code - ranges.uChars[index];
        return (0x81 + Math.floor(pointer / 12600)) * 0x1000000 +
            (0x30 + Math.floor(pointer / 1260) % 10) * 0x10000 +
            (0x81 + Math.floor(pointer / 10) % 126) * 0x100 + 0x30 + pointer % 10;
    }
    #invalid(token, output) {
        if (token.replacement)
            throw this.#handler.replacementError(token.char, token.index);
        const replacement = this.#handler.resolve(token.char, token.index);
        if (replacement === null)
            return false;
        if (replacement === undefined) {
            if (!this.#flushSequence(output))
                return false;
            output.writeByte(this.#defaultCharByte);
        }
        else {
            for (const char of replacement) {
                if (!this.#emit({ char, index: token.index, replacement: true }, output))
                    return false;
            }
        }
        return true;
    }
    #flushSequence(output) {
        if (!this.#node)
            return true;
        const code = this.#node[DEF_CHAR];
        const sequence = this.#sequence;
        this.#node = null;
        this.#sequence = [];
        if (typeof code === "number") {
            output.writeCode(code);
            return true;
        }
        const first = this.#codec.encodeTableSeq[SEQ_START - this.#mapping(sequence[0].char)][DEF_CHAR];
        if (typeof first === "number") {
            output.writeCode(first);
        }
        else if (!this.#invalid(sequence[0], output))
            return false;
        for (const token of sequence.slice(1)) {
            if (!this.#emit(token, output))
                return false;
        }
        return true;
    }
    #emit(token, output) {
        const mapped = this.#mapping(token.char);
        if (this.#node) {
            const next = this.#node[token.char.codePointAt(0)];
            if (typeof next === "object") {
                this.#sequence.push(token);
                this.#node = next;
                return true;
            }
            if (typeof next === "number") {
                output.writeCode(next);
                this.#node = null;
                this.#sequence = [];
                return true;
            }
            if (mapped === UNASSIGNED)
                return this.#invalid(token, output);
            if (!this.#flushSequence(output))
                return false;
            return this.#emit(token, output);
        }
        if (mapped === UNASSIGNED)
            return this.#invalid(token, output);
        if (mapped <= SEQ_START) {
            this.#node = this.#codec.encodeTableSeq[SEQ_START - mapped];
            this.#sequence = [token];
        }
        else {
            output.writeCode(mapped);
        }
        return true;
    }
    #reset() {
        this.#handler.clear();
        this.#node = null;
        this.#sequence = [];
    }
    #write(str, final) {
        const output = new EncodingBuffer(this.#backend, str.length * 3);
        try {
            for (const token of this.#handler.read(str, final)) {
                if (!this.#emit(token, output)) {
                    this.#reset();
                    return null;
                }
            }
            if (final) {
                while (this.#node) {
                    if (!this.#flushSequence(output)) {
                        this.#reset();
                        return null;
                    }
                }
            }
            return output.finish();
        }
        catch (error) {
            this.#reset();
            throw error;
        }
    }
    write(str) { return this.#write(str, false); }
    end() {
        if (this.#handler.hasPending || this.#node)
            return this.#write("", true);
    }
}
class DBCSDecoder {
    #defaultCharUnicode;
    #fatal;
    constructor(codec, backend, options) {
        this.asciiCompatible = codec.asciiCompatible;
        this.backend = backend;
        this.nodeIdx = 0;
        this.prevBytes = [];
        this.decodeTable = codec.decodeTable;
        this.decodeTableSeq = codec.decodeTableSeq;
        this.#defaultCharUnicode = getDefaultCharUnicode(options);
        this.#fatal = !!options?.fatal;
        this.gb18030 = codec.gb18030Decode;
    }
    #fail() {
        throw new TypeError("Invalid multibyte sequence");
    }
    write(buf) {
        if (buf.length === 0)
            return "";
        if (buf.length >= NATIVE_ASCII_MIN_BYTES && this.asciiCompatible && this.nodeIdx === 0 && this.prevBytes.length === 0 && !Array.isArray(buf)) {
            if ((buf[0] | buf[buf.length - 1]) < 0x80 && this.backend.isAscii?.(buf)) {
                return this.backend.decodeBytes(buf, "ascii");
            }
            const asciiLength = asciiPrefixLength(buf);
            if (asciiLength === buf.length)
                return this.backend.decodeBytes(buf, "ascii");
            if (asciiLength >= 64) {
                return this.backend.decodeBytes(buf.subarray(0, asciiLength), "ascii") + this.write(buf.subarray(asciiLength));
            }
        }
        let newBuf = getUnits(this.backend, buf.length + this.prevBytes.length);
        const errors = this.#defaultCharUnicode === "\uFFFD" ? undefined : [];
        let nodeIdx = this.nodeIdx;
        const prevBytes = this.prevBytes;
        const prevOffset = this.prevBytes.length;
        let seqStart = -this.prevBytes.length;
        let j = 0;
        const decodeTable = this.decodeTable;
        for (let i = 0; i < buf.length; i++) {
            if (nodeIdx === 0 && i >= 0) {
                for (; i < buf.length; i++) {
                    let uCode = decodeTable[buf[i]];
                    if (uCode <= NODE_START && i + 1 < buf.length) {
                        uCode = decodeTable[((NODE_START - uCode) << 8) | buf[i + 1]];
                        if ((uCode >>> 0) > 0xFFFF)
                            break;
                        i++;
                    }
                    else if ((uCode >>> 0) > 0xFFFF)
                        break;
                    newBuf[j++] = uCode;
                }
                seqStart = i;
                if (i === buf.length)
                    break;
            }
            const curByte = (i >= 0) ? buf[i] : prevBytes[i + prevOffset];
            let uCode = decodeTable[(nodeIdx << 8) | curByte];
            if (uCode >= 0) {
            }
            else if (uCode === UNASSIGNED) {
                uCode = 0xFFFD;
                if (this.#fatal)
                    this.#fail();
                errors?.push(j);
                if (i - seqStart !== 1 || curByte < 0x80) {
                    i = seqStart;
                }
            }
            else if (uCode === GB18030_CODE) {
                let ptr;
                if (i >= 3) {
                    ptr = (buf[i - 3] - 0x81) * 12600 + (buf[i - 2] - 0x30) * 1260 + (buf[i - 1] - 0x81) * 10 + (curByte - 0x30);
                }
                else {
                    ptr = (prevBytes[i - 3 + prevOffset] - 0x81) * 12600 +
                        (((i - 2 >= 0) ? buf[i - 2] : prevBytes[i - 2 + prevOffset]) - 0x30) * 1260 +
                        (((i - 1 >= 0) ? buf[i - 1] : prevBytes[i - 1 + prevOffset]) - 0x81) * 10 +
                        (curByte - 0x30);
                }
                if (ptr < GB18030_GAP_START) {
                    const idx = findIdx(this.gb18030.gbChars, ptr);
                    uCode = this.gb18030.uChars[idx] + ptr - this.gb18030.gbChars[idx];
                }
                else if (ptr >= GB18030_SUPPLEMENTARY_START && ptr <= GB18030_MAX_POINTER) {
                    uCode = 0x10000 + ptr - GB18030_SUPPLEMENTARY_START;
                }
                else {
                    if (this.#fatal)
                        this.#fail();
                    uCode = 0xFFFD;
                    errors?.push(j);
                }
            }
            else if (uCode <= NODE_START) {
                nodeIdx = NODE_START - uCode;
                continue;
            }
            else {
                const seq = this.decodeTableSeq[SEQ_START - uCode];
                if (j + seq.length + buf.length - 1 - i > newBuf.length) {
                    const grown = this.backend.allocRawChars(newBuf.length + seq.length);
                    grown.set(newBuf.subarray(0, j));
                    newBuf = grown;
                }
                for (let k = 0; k < seq.length - 1; k++) {
                    uCode = seq[k];
                    newBuf[j++] = uCode;
                }
                uCode = seq[seq.length - 1];
            }
            if (uCode >= 0x10000) {
                uCode -= 0x10000;
                const uCodeLead = 0xD800 | (uCode >> 10);
                newBuf[j++] = uCodeLead;
                uCode = 0xDC00 | (uCode & 0x3FF);
            }
            newBuf[j++] = uCode;
            nodeIdx = 0;
            seqStart = i + 1;
        }
        this.nodeIdx = nodeIdx;
        if (seqStart >= 0) {
            prevBytes.length = buf.length - seqStart;
            for (let i = seqStart; i < buf.length; i++)
                prevBytes[i - seqStart] = buf[i];
        }
        else {
            let retained = 0;
            for (let i = seqStart + prevOffset; i < prevOffset; i++)
                prevBytes[retained++] = prevBytes[i];
            for (let i = 0; i < buf.length; i++)
                prevBytes[retained++] = buf[i];
            prevBytes.length = retained;
        }
        return replaceDecodeErrors(this.backend.rawCharsToResult(newBuf, j), errors, this.#defaultCharUnicode);
    }
    end() {
        if (this.prevBytes.length === 0)
            return "";
        if (this.#fatal)
            this.#fail();
        if (this.gb18030) {
            this.prevBytes.length = 0;
            this.nodeIdx = 0;
            return this.#defaultCharUnicode;
        }
        let ret = "";
        while (this.prevBytes.length > 0) {
            ret += this.#defaultCharUnicode;
            const bytesArr = this.prevBytes.slice(1);
            this.prevBytes.length = 0;
            this.nodeIdx = 0;
            if (bytesArr.length > 0) {
                ret += this.write(bytesArr);
            }
        }
        this.prevBytes.length = 0;
        this.nodeIdx = 0;
        return ret;
    }
}
function findIdx(table, val) {
    if (table[0] > val) {
        return -1;
    }
    let l = 0;
    let r = table.length;
    while (l < r - 1) {
        const mid = l + ((r - l + 1) >> 1);
        if (table[mid] <= val) {
            l = mid;
        }
        else {
            r = mid;
        }
    }
    return l;
}
export const _dbcs = DBCSCodec;
