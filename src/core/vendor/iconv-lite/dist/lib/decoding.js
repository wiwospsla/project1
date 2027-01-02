const SMALL_UNITS = 32;
const SHARED_UNITS = 8192;
let sharedUnits;
export const NATIVE_ASCII_MIN_BYTES = SMALL_UNITS + 1;
export function getUnits(backend, length) {
    return length <= SMALL_UNITS || length > SHARED_UNITS
        ? backend.allocRawChars(length)
        : (sharedUnits ??= new Uint16Array(SHARED_UNITS));
}
export function getDefaultCharUnicode(options) {
    const replacement = options?.defaultCharUnicode;
    if (replacement === undefined)
        return "\uFFFD";
    if (typeof replacement !== "string")
        throw new TypeError("defaultCharUnicode must be a string");
    return replacement;
}
export function replaceDecodeErrors(text, errors, replacement) {
    if (!errors?.length)
        return text;
    const parts = [];
    let start = 0;
    for (const index of errors) {
        parts.push(text.slice(start, index), replacement);
        start = index + 1;
    }
    parts.push(text.slice(start));
    return parts.join("");
}
const WORD_SCAN_MIN_BYTES = 256;
const NON_ASCII_WORD = 0x80808080 | 0;
export function asciiPrefixLength(bytes, end = bytes.length) {
    let i = 0;
    if (end >= WORD_SCAN_MIN_BYTES) {
        for (; (bytes.byteOffset + i) % 4 !== 0; i++)
            if (bytes[i] & 0x80)
                return i;
        const words = new Int32Array(bytes.buffer, bytes.byteOffset + i, (end - i) >> 2);
        let k = 0;
        while (k + 3 < words.length && ((words[k] | words[k + 1] | words[k + 2] | words[k + 3]) & NON_ASCII_WORD) === 0)
            k += 4;
        i += k * 4;
    }
    for (; i + 7 < end; i += 8) {
        if ((bytes[i] | bytes[i + 1] | bytes[i + 2] | bytes[i + 3] |
            bytes[i + 4] | bytes[i + 5] | bytes[i + 6] | bytes[i + 7]) & 0x80)
            break;
    }
    for (; i < end; i++)
        if (bytes[i] & 0x80)
            return i;
    return end;
}
