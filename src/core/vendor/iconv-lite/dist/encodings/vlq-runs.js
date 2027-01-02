const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
let B64_VALUE;
function getB64Value() {
    const table = new Uint8Array(128).fill(255);
    for (let i = 0; i < B64.length; i++) {
        table[B64.charCodeAt(i)] = i;
    }
    return table;
}
export function forEachVlqRun(payload, addRun) {
    const b64Value = B64_VALUE ||= getB64Value();
    let offset = 0;
    function read() {
        let value = 0;
        let multiplier = 1;
        let digit;
        do {
            digit = b64Value[payload.charCodeAt(offset++)];
            value += (digit & 31) * multiplier;
            multiplier *= 32;
        } while ((digit & 32) !== 0);
        const magnitude = Math.floor(value / 2);
        return (value & 1) === 1 ? -magnitude : magnitude;
    }
    let uCode = read();
    offset++;
    let dbcs = read();
    let unicodeOffset = offset + 1;
    let lengthOffset = payload.indexOf(".", unicodeOffset) + 1;
    let dbcsOffset = payload.indexOf(".", lengthOffset) + 1;
    const lengthsEnd = dbcsOffset - 1;
    while (lengthOffset < lengthsEnd) {
        offset = lengthOffset;
        const length = read();
        lengthOffset = offset;
        addRun(dbcs, uCode, length);
        if (lengthOffset === lengthsEnd)
            break;
        offset = unicodeOffset;
        uCode += length + read();
        unicodeOffset = offset;
        offset = dbcsOffset;
        dbcs += length + read();
        dbcsOffset = offset;
    }
}
export function forEachDerivedRun(payload, rows, from, to, addRun) {
    const used = new Uint8Array(to - from + 1);
    forEachVlqRun(payload, (dbcs, uCode, length) => {
        addRun(dbcs, uCode, length);
        const start = Math.max(uCode, from);
        const end = Math.min(uCode + length, to + 1);
        if (start < end)
            used.fill(1, start - from, end - from);
    });
    let next = from;
    for (const row of rows) {
        for (let lead = row[0]; lead <= row[1]; lead++) {
            for (let k = 2; k < row.length; k += 2) {
                for (let trail = row[k], last = row[k + 1]; trail <= last;) {
                    while (next <= to && used[next - from] === 1)
                        next++;
                    if (next > to)
                        return;
                    let length = 1;
                    while (trail + length <= last && next + length <= to && used[next + length - from] === 0)
                        length++;
                    addRun((lead << 8) | trail, next, length);
                    trail += length;
                    next += length;
                }
            }
        }
    }
}
