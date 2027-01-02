import big5Added from "./tables/big5-added.js";
import cp936Table from "./tables/cp936.js";
import cp949Table from "./tables/cp949.js";
import cp950Table from "./tables/cp950.js";
import gb18030Ranges from "./tables/gb18030-ranges.js";
import gbkAdded from "./tables/gbk-added.js";
import shiftjisTable from "./tables/shiftjis.js";
const gb18030EncoderTable = {
    0xE5E5: null,
    0xE78D: 0xA6D9,
    0xE78E: 0xA6DA,
    0xE78F: 0xA6DB,
    0xE790: 0xA6DC,
    0xE791: 0xA6DD,
    0xE792: 0xA6DE,
    0xE793: 0xA6DF,
    0xE794: 0xA6EC,
    0xE795: 0xA6ED,
    0xE796: 0xA6F3,
    0xE81E: 0xFE59,
    0xE826: 0xFE61,
    0xE82B: 0xFE66,
    0xE82C: 0xFE67,
    0xE832: 0xFE6D,
    0xE843: 0xFE7E,
    0xE854: 0xFE90,
    0xE864: 0xFEA0
};
let gbkEncoderTable;
function getGbkEncoderTable() {
    const table = {};
    for (const [code, bytes] of Object.entries(gb18030EncoderTable)) {
        if (bytes !== null)
            table[String.fromCharCode(Number(code))] = bytes;
    }
    return table;
}
export const shiftjis = {
    type: "_dbcs",
    table: shiftjisTable,
    leadBytes: [[0x81, 0x9F], [0xE0, 0xFC]],
    encodeAdd: { "\u00a5": 0x5C, "\u203E": 0x7E, "\u2212": 0x817C },
    encodeSkipVals: [{ from: 0xED40, to: 0xF9FC }]
};
export const cp936 = {
    type: "_dbcs",
    table: cp936Table
};
export const gbk = {
    type: "_dbcs",
    table: function () { return [cp936Table(), gbkAdded()]; },
    gb18030Decode: gb18030Ranges,
    gb18030EncoderTable,
    encodeSkipVals: [0x8135F437],
    get encodeAdd() { return (gbkEncoderTable ||= getGbkEncoderTable()); }
};
export const gb18030 = {
    type: "_dbcs",
    table: function () { return [cp936Table(), gbkAdded()]; },
    gb18030: gb18030Ranges,
    gb18030EncoderTable,
    encodeSkipVals: [0x80],
    encodeAdd: { "€": 0xA2E3 }
};
export const cp949 = {
    type: "_dbcs",
    table: cp949Table,
    leadBytes: [[0x81, 0xFE]]
};
export const cp950 = {
    type: "_dbcs",
    table: cp950Table,
    encodeSkipVals: [0xa2a4, 0xa2a5, 0xa2a7, 0xa2a6, 0xa2cc, 0xa2ce]
};
export const big5hkscs = {
    type: "_dbcs",
    leadBytes: [[0x81, 0xFE]],
    table: function () { return [cp950Table(), big5Added()]; },
    encodeSkipVals: [
        { from: 0x8140, to: 0xA0FE },
        0xa2a4, 0xa2a5, 0xa2a7, 0xa2a6, 0xa2cc, 0xa2ce
    ]
};
export default {
    shiftjis,
    csshiftjis: "shiftjis",
    mskanji: "shiftjis",
    sjis: "shiftjis",
    windows31j: "shiftjis",
    ms31j: "shiftjis",
    xsjis: "shiftjis",
    windows932: "shiftjis",
    ms932: "shiftjis",
    932: "shiftjis",
    cp932: "shiftjis",
    gb23121980: "cp936",
    euccn: "cp936",
    windows936: "cp936",
    ms936: "cp936",
    936: "cp936",
    cp936,
    gbk,
    xgbk: "gbk",
    isoir58: "gbk",
    gb18030,
    windows949: "cp949",
    ms949: "cp949",
    949: "cp949",
    cp949,
    cseuckr: "cp949",
    csksc56011987: "cp949",
    euckr: "cp949",
    isoir149: "cp949",
    korean: "cp949",
    ksc56011987: "cp949",
    ksc56011989: "cp949",
    ksc5601: "cp949",
    windows950: "cp950",
    ms950: "cp950",
    950: "cp950",
    cp950,
    big5: "big5hkscs",
    big5hkscs,
    cnbig5: "big5hkscs",
    csbig5: "big5hkscs",
    xxbig5: "big5hkscs"
};
