import * as internal from "./internal.js";
import * as utf32 from "./utf32.js";
import * as utf16 from "./utf16.js";
import * as utf7 from "./utf7.js";
import * as eucjp from "./eucjp.js";
import * as iso2022jp from "./iso2022jp.js";
import * as sbcsCodec from "./sbcs-codec.js";
import sbcsData from "./sbcs-data.js";
import sbcsDataGenerated from "./sbcs-data-generated.js";
import * as dbcsCodec from "./dbcs-codec.js";
import dbcsData from "./dbcs-data.js";
import windowsCodepages from "./windows-codepages.js";
import whatwgAliases from "./whatwg-aliases.js";
const modules = [internal, utf32, utf16, utf7, eucjp, iso2022jp, sbcsCodec, sbcsData, sbcsDataGenerated, dbcsCodec, dbcsData, windowsCodepages, whatwgAliases];
export default function getEncodings() {
    return Object.assign(Object.create(null), ...modules);
}
