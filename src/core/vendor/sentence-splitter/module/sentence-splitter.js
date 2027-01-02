import { English } from "./parser/lang/English.js";
import { getCharacterTable } from "./parser/CharacterTable.js";
import { scan } from "./parser/scanner.js";
import { build } from "./parser/builder.js";
export const SentenceSplitterSyntax = {
    WhiteSpace: "WhiteSpace",
    Punctuation: "Punctuation",
    Sentence: "Sentence",
    Str: "Str",
    PairMark: "PairMark"
};
export const DefaultSentenceSplitterOptions = {
    separatorCharacters: [
        ".", // period
        "．", // (ja) zenkaku-period
        "。", // (ja) 句点
        "?", // question mark
        "!", //  exclamation mark
        "？", // (ja) zenkaku question mark
        "！" // (ja) zenkaku exclamation mark
    ]
};
export const DefaultAbbrMarkerOptions = {
    language: English
};
/*
 * Implementation note:
 *
 * It works in two steps, and they share only flat arrays of integers.
 *
 * 1. scan (parser/scanner.ts): read the text as UTF-16 code units, and write tokens into Int32Array.
 *    A token refers to the text by indexes. This step does not create node objects and strings.
 * 2. build (parser/builder.ts): create node objects from the tokens. Each node is created once.
 */
const resolveOptions = (options = {}) => {
    const separatorOptions = options.SeparatorParser;
    const abbrMarkerOptions = options.AbbrMarker;
    return {
        table: getCharacterTable(separatorOptions && separatorOptions.separatorCharacters
            ? separatorOptions.separatorCharacters
            : DefaultSentenceSplitterOptions.separatorCharacters),
        language: abbrMarkerOptions && abbrMarkerOptions.language
            ? abbrMarkerOptions.language
            : DefaultAbbrMarkerOptions.language
    };
};
/**
 * split `text` into Sentence nodes
 */
export function split(text, options) {
    const { table, language } = resolveOptions(options);
    return build(scan(text, table, language), text, undefined, 0, 1, 0, 0);
}
/**
 * Convert Paragraph Node to Paragraph node that convert children to Sentence node
 * This Node is based on TxtAST.
 * See https://github.com/textlint/textlint/blob/master/docs/txtnode.md
 */
export function splitAST(paragraphNode, options) {
    const { table, language } = resolveOptions(options);
    // Scan only the text of the node, not the whole file.
    // `raw` starts at `range[0]` in the file, and the first line of `raw` starts at `loc.start.column`.
    const text = paragraphNode.raw;
    const children = paragraphNode.children;
    const startOffset = paragraphNode.range[0];
    // Header Node's children does not start with index 0
    // Example: # Header
    // It firstChildPadding is `2`
    const firstChildPadding = children[0] ? children[0].range[0] - startOffset : 0;
    return {
        ...paragraphNode,
        children: build(scan(text, table, language, children, startOffset), text, children, startOffset, paragraphNode.loc.start.line, paragraphNode.loc.start.column, firstChildPadding)
    };
}
//# sourceMappingURL=sentence-splitter.js.map