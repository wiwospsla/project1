import { makeUnexpectedFileContentError } from '../../ParseError.js';
import { TrackType } from '../../type.js';
import { IdentificationHeader } from './Theora.js';
class TheoraContentError extends makeUnexpectedFileContentError('Theora') {
}
/**
 * Ref:
 * - https://theora.org/doc/Theora.pdf
 */
export class TheoraStream {
    metadata;
    durationOnLastPage = true;
    identification;
    lastPageHeader;
    lastGranulePosition;
    constructor(metadata, _options, _tokenizer) {
        this.metadata = metadata;
    }
    /**
     * Vorbis 1 parser
     * @param header Ogg Page Header
     * @param pageData Page data
     */
    async parsePage(header, pageData) {
        this.lastPageHeader = header;
        if (Number.isSafeInteger(header.absoluteGranulePosition) && header.absoluteGranulePosition >= 0) {
            this.lastGranulePosition = header.absoluteGranulePosition;
        }
        if (header.headerType.firstPage) {
            await this.parseFirstPage(header, pageData);
        }
    }
    /**
     * @param endOfStream Whether the end of the input was reached
     * @param tail Header of the final page, if it was not the last page parsed
     */
    calculateDuration(endOfStream, tail) {
        const info = this.identification;
        const lastPageHeader = tail ?? this.lastPageHeader;
        const granule = tail ? tail.absoluteGranulePosition : this.lastGranulePosition;
        if (!info ||
            !lastPageHeader ||
            !(endOfStream || lastPageHeader.headerType.lastPage) ||
            granule === undefined ||
            info.frn <= 0 ||
            info.frd <= 0) {
            return;
        }
        // The granule position packs the key frame and the offset from that key frame.
        // Since Theora 3.2.1 the key frame part is one-based; earlier versions are zero-based.
        const scale = 2 ** info.keyframeGranuleShift;
        const legacy = info.vmaj * 65536 + info.vmin * 256 + info.vrev < 0x030201;
        const frames = Math.floor(granule / scale) + (granule % scale) + Number(legacy);
        if (frames > 0) {
            const duration = (frames * info.frd) / info.frn;
            this.metadata.format.trackInfo[0].duration = duration;
        }
    }
    /**
     * Parse first Theora Ogg page. the initial identification header packet
     */
    async parseFirstPage(_header, pageData) {
        this.metadata.setFormat('codec', 'Theora');
        this.metadata.setFormat('videoCodec', { name: 'theora' });
        if (pageData.length < IdentificationHeader.len) {
            throw new TheoraContentError('Truncated Theora identification header');
        }
        const idHeader = IdentificationHeader.get(pageData, 0);
        this.identification = idHeader;
        // Zero: the encoder did not give a nominal bitrate
        if (idHeader.nombr > 0) {
            this.metadata.setFormat('bitrate', idHeader.nombr);
        }
        this.metadata.setFormat('hasVideo', true);
        // The picture is a region of the coded frame, of which the size is a multiple of 16
        const squarePixels = idHeader.aspn === 0 || idHeader.aspd === 0;
        this.metadata.addStreamInfo({
            type: TrackType.video,
            codecName: 'Theora',
            codec: { name: 'theora' },
            ...(idHeader.nombr > 0 ? { bitrate: idHeader.nombr } : {}),
            video: {
                pixelWidth: idHeader.picw,
                pixelHeight: idHeader.pich,
                displayWidth: squarePixels ? idHeader.picw : Math.round((idHeader.picw * idHeader.aspn) / idHeader.aspd),
                displayHeight: idHeader.pich,
                ...(idHeader.frd > 0 && idHeader.frn > 0 ? { frameRate: idHeader.frn / idHeader.frd } : {})
            }
        });
    }
    flush() {
        return Promise.resolve();
    }
}
