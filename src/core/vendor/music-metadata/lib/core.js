/**
 * Cross-platform entry point for reading and writing metadata.
 */
import { fromBlob, fromBuffer, fromWebStream } from 'strtok3';
import { allParsers } from './AllParsers.js';
import { getTokenizerOptions } from './common/Allocation.js';
import { ParserFactory } from './ParserFactory.js';
export { scanAppendingHeaders } from './id3v1/TrailingTags.js';
export * from './ParseError.js';
export { CouldNotDetermineFileTypeError, UnsupportedFileTypeError } from './ParseError.js';
export { LyricsContentType, TimestampFormat, TrackType } from './type.js';
export * from './write/browser.js';
/**
 * Parse Web API File
 * Requires Blob to be able to stream using a ReadableStreamBYOBReader, only available since Node.js ≥ 20
 * @param blob - Blob to parse
 * @param options - Parsing options
 * @returns Metadata
 */
export async function parseBlob(blob, options = {}) {
    const tokenizer = fromBlob(blob, getTokenizerOptions(options));
    try {
        return await parseFromTokenizer(tokenizer, options);
    }
    finally {
        await tokenizer.close();
    }
}
/**
 * Parse audio from Web Stream.Readable
 * @param webStream - WebStream to read the audio track from
 * @param options - Parsing options
 * @param fileInfo - File information object or MIME-type string
 * @returns Metadata
 */
export async function parseWebStream(webStream, fileInfo, options = {}) {
    const tokenizer = fromWebStream(webStream, getTokenizerOptions(options, typeof fileInfo === 'string' ? { mimeType: fileInfo } : fileInfo));
    try {
        return await parseFromTokenizer(tokenizer, options);
    }
    finally {
        await tokenizer.close();
    }
}
/**
 * Parse audio from memory
 * @param uint8Array - Uint8Array holding audio data
 * @param fileInfo - File information object or MIME-type string
 * @param options - Parsing options
 * @returns Metadata
 * Ref: https://github.com/Borewit/strtok3/blob/e6938c81ff685074d5eb3064a11c0b03ca934c1d/src/index.ts#L15
 */
export async function parseBuffer(uint8Array, fileInfo, options = {}) {
    const tokenizer = fromBuffer(uint8Array, getTokenizerOptions(options, typeof fileInfo === 'string' ? { mimeType: fileInfo } : fileInfo));
    return parseFromTokenizer(tokenizer, options);
}
/**
 * Parse audio from ITokenizer source
 * @param tokenizer - Audio source implementing the tokenizer interface
 * @param options - Parsing options
 * @returns Metadata
 */
export function parseFromTokenizer(tokenizer, options) {
    const parserFactory = new ParserFactory(allParsers);
    return parserFactory.parse(tokenizer, options);
}
export { getArtist, getArtists } from './common/Artists.js';
export { getCodecDisplayName } from './common/Codec.js';
/**
 * Create a dictionary ordered by their tag id (key)
 * @param nativeTags list of tags
 * @returns tags indexed by id
 */
export { orderTags } from './common/Util.js';
export { lrcToLyrics, lyricsToLrc } from './lrc/LrcText.js';
/**
 * Convert rating to 1-5 star rating
 * @param rating Normalized rating [0..1] (common.rating[n].rating)
 * @returns Number of stars: 1, 2, 3, 4 or 5 stars
 */
export function ratingToStars(rating) {
    return rating === undefined ? 0 : 1 + Math.round(rating * 4);
}
/**
 * Get the most likely cover image: a picture of the tags of the file, otherwise that of a track.
 * For a track, a picture of its tags goes before the picture of a video track.
 * @param metadata Metadata of the file
 * @return Cover image, if any, otherwise null
 */
export function getCover({ common, tracks }) {
    return (selectCover(common.picture) ??
        selectCover(tracks.flatMap(track => track.common.picture ?? [])) ??
        tracks.find(track => track.video?.picture)?.video?.picture ??
        null);
}
/**
 * Select most likely cover image.
 * @param pictures Usually metadata.common.picture
 * @return Cover image, if any, otherwise null
 * @deprecated Use `getCover`, which also finds the cover of a track.
 */
export function selectCover(pictures) {
    return (pictures?.find(picture => picture.type && ['front', 'cover', 'cover (front)'].includes(picture.type.toLowerCase())) ??
        pictures?.[0] ??
        null);
}
/**
 * Implementation only available when loaded as Node.js
 * This method will throw an Error, always.
 */
export async function parseFile(_filePath, _options = {}) {
    throw new Error('This function require a Node engine. To load Web API File objects use parseBlob instead.');
}
/**
 * Implementation only available when loaded as Node.js
 * This method will throw an Error, always.
 */
export async function parseStream(_stream, _fileInfo, _options = {}) {
    throw new Error('This function require a Node engine.');
}
/**
 * Return a list of supported mime-types
 */
export function getSupportedMimeTypes() {
    return new ParserFactory(allParsers).getSupportedMimeTypes();
}
