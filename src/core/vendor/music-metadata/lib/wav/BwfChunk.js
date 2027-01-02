import { textDecode } from '@borewit/text-codec';
import * as Token from 'token-types';
import { isMultiByteUtf8, stripNulls } from '../common/Util.js';
/**
 * Broadcast Audio Extension Chunk
 * Ref: https://tech.ebu.ch/docs/tech/tech3285.pdf
 */
export class BroadcastAudioExtensionChunk {
    /** Size of the fields which every version holds */
    static minLength = 348;
    len;
    /** Whether `get` read a text field as UTF-8 */
    hasUtf8 = false;
    /** @param length Size of the chunk, at least `minLength` */
    constructor(length) {
        // Reserved bytes and CodingHistory are skipped by the RIFF reader.
        this.len = Math.min(length, 422);
    }
    get(uint8array, off) {
        const version = Token.UINT16_LE.get(uint8array, off + 346);
        const result = {
            description: this.readText(uint8array, off, 256),
            originator: this.readText(uint8array, off + 256, 32),
            originatorReference: this.readText(uint8array, off + 288, 32),
            originationDate: this.readText(uint8array, off + 320, 10),
            originationTime: this.readText(uint8array, off + 330, 8),
            timeReferenceLow: Token.UINT32_LE.get(uint8array, off + 338),
            timeReferenceHigh: Token.UINT32_LE.get(uint8array, off + 342),
            version
        };
        // Accept short historical headers, but never borrow fields from the next chunk.
        if (version >= 1 && this.len >= 412) {
            result.umid = new Token.Uint8ArrayType(64).get(uint8array, off + 348);
        }
        if (version >= 2 && this.len >= 422) {
            const fields = [
                'loudnessValue',
                'loudnessRange',
                'maxTruePeakLevel',
                'maxMomentaryLoudness',
                'maxShortTermLoudness'
            ];
            for (const [index, field] of fields.entries()) {
                const value = Token.INT16_LE.get(uint8array, off + 412 + index * 2);
                // EBU Tech 3285 v2: ignore 0x7fff and all values outside the defined ranges.
                if (value >= (field === 'loudnessRange' ? 0 : -9999) && value <= 9999) {
                    result[field] = value;
                }
            }
        }
        return result;
    }
    /** Read a text field: it should be ASCII, but applications such as FFmpeg write UTF-8 */
    readText(uint8array, offset, length) {
        const field = uint8array.subarray(offset, offset + length);
        const isUtf8 = isMultiByteUtf8(field);
        this.hasUtf8 ||= isUtf8;
        return stripNulls(textDecode(field, isUtf8 ? 'utf-8' : 'ascii')).trim();
    }
}
