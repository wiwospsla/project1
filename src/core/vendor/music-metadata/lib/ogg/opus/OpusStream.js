import * as Token from 'token-types';
import { VorbisStream } from '../vorbis/VorbisStream.js';
import * as Opus from './Opus.js';
import { OpusContentError } from './Opus.js';
/**
 * Opus parser
 * Internet Engineering Task Force (IETF) - RFC 6716
 * Used by OggStream
 */
export class OpusStream extends VorbisStream {
    idHeader = null;
    constructor(metadata, options) {
        super(metadata, options);
        this.durationOnLastPage = true;
        this.parsePacketsOnPageEnd = true;
    }
    /**
     * Parse first Opus Ogg page
     * @param {IPageHeader} header
     * @param {Uint8Array} pageData
     */
    parseFirstPage(_header, pageData) {
        this.metadata.setFormat('codec', 'Opus');
        this.metadata.setAudioCodec({ name: 'opus' });
        this.metadata.setFormat('lossless', false);
        // Parse Opus ID Header
        this.idHeader = new Opus.IdHeader(pageData.length).get(pageData, 0);
        if (this.idHeader.magicSignature !== 'OpusHead') {
            throw new OpusContentError('Illegal ogg/Opus magic-signature');
        }
        // RFC 7845, 5.1: an input sample rate of 0 is unspecified; Opus is decoded at 48 kHz
        this.metadata.setFormat('sampleRate', this.idHeader.inputSampleRate || 48000);
        this.metadata.setFormat('numberOfChannels', this.idHeader.channelCount);
        this.metadata.setAudioOnly();
    }
    async parseFullPage(pageData) {
        const magicSignature = new Token.StringType(8, 'ascii').get(pageData, 0);
        switch (magicSignature) {
            case 'OpusTags':
                await this.parseUserCommentList(pageData, 8);
                break;
            default:
                break;
        }
    }
    calculateDuration(endOfStream, lastPageHeader = this.lastPageHeader) {
        if (lastPageHeader &&
            (endOfStream || lastPageHeader.headerType.lastPage) &&
            lastPageHeader.absoluteGranulePosition >= 0) {
            // Calculate duration from last page we already read
            // A stream without audio ends before the pre-skip
            const pos_48bit = Math.max(0, lastPageHeader.absoluteGranulePosition - this.idHeader.preSkip);
            this.metadata.setFormat('numberOfSamples', pos_48bit);
            this.metadata.setFormat('duration', pos_48bit / 48000);
        }
    }
}
