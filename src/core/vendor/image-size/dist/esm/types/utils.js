const BOX_HEADER_SIZE = 8;
const EXTENDED_BOX_HEADER_SIZE = 16;
export const fourCC = (text) => (text.charCodeAt(0) << 24) |
    (text.charCodeAt(1) << 16) |
    (text.charCodeAt(2) << 8) |
    text.charCodeAt(3);
function readBox(view, offset, boxCode) {
    const remaining = view.byteLength - offset;
    if (remaining < BOX_HEADER_SIZE)
        return undefined;
    const sizeField = view.u32be(offset);
    let boxSize;
    if (sizeField === 1) {
        if (remaining < EXTENDED_BOX_HEADER_SIZE)
            return undefined;
        const largeSize = view.u64be(offset + 8);
        if (largeSize < BigInt(EXTENDED_BOX_HEADER_SIZE) ||
            largeSize > BigInt(remaining)) {
            return undefined;
        }
        boxSize = Number(largeSize);
    }
    else if (sizeField === 0) {
        boxSize = remaining;
    }
    else {
        boxSize = sizeField;
    }
    if (remaining < boxSize)
        return undefined;
    return {
        offset,
        size: boxSize,
        matches: view.u32be(offset + 4) === boxCode,
    };
}
export function findBox(view, boxName, startOffset) {
    const boxCode = fourCC(boxName);
    let currentOffset = startOffset;
    while (currentOffset < view.byteLength) {
        if (view.byteLength - currentOffset < BOX_HEADER_SIZE)
            break;
        const box = readBox(view, currentOffset, boxCode);
        if (!box)
            break;
        if (box.matches) {
            return { name: boxName, offset: box.offset, size: box.size };
        }
        currentOffset += Math.max(box.size, BOX_HEADER_SIZE);
    }
    return undefined;
}
