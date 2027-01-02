import { tryParseApeHeader } from '../../apev2/APEv2Parser.js';
import { BasicParser } from '../../common/BasicParser.js';
import { MusepackContentError } from '../MusepackConentError.js';
import { BitReader } from './BitReader.js';
import * as SV7 from './StreamVersion7.js';
/** Number of samples per channel in a frame */
const frameLength = 1152;
/** Delay of the decoder in samples, which is not compensated without true gapless */
const synthesisDelay = 481;
/** Number of samples per channel, calculated as libmpcdec does */
function getNumberOfSamples(header) {
    const unused = header.trueGapless ? frameLength - (header.lastFrameLength || frameLength) : synthesisDelay;
    return Math.max(0, frameLength * header.frameCount - unused);
}
export class MpcSv7Parser extends BasicParser {
    bitreader = null;
    audioLength = 0;
    duration = null;
    async parse() {
        const header = await this.tokenizer.readToken(SV7.Header);
        if (header.signature !== 'MP+') {
            throw new MusepackContentError('Unexpected magic number');
        }
        this.metadata.setFormat('container', 'Musepack, SV7');
        this.metadata.setFormat('lossless', false);
        this.metadata.setFormat('sampleRate', header.sampleFrequency);
        const numberOfSamples = getNumberOfSamples(header);
        this.metadata.setFormat('numberOfSamples', numberOfSamples);
        this.duration = numberOfSamples / header.sampleFrequency;
        this.metadata.setFormat('duration', this.duration);
        this.bitreader = new BitReader(this.tokenizer);
        // SV7 is always stereo, the stereo flags in the header only tell how the two channels are coded
        this.metadata.setFormat('numberOfChannels', 2);
        const version = await this.bitreader.read(8);
        this.metadata.setFormat('codec', (version / 100).toFixed(2));
        this.metadata.setAudioCodec({ name: 'musepack7' });
        this.metadata.setFormat('tool', `Musepack ${(version / 100).toFixed(2)}`);
        await this.skipAudioData(header.frameCount);
        return tryParseApeHeader(this.metadata, this.tokenizer, this.options);
    }
    async skipAudioData(frameCount) {
        while (frameCount-- > 0) {
            const frameLength = await this.bitreader.read(20);
            this.audioLength += 20 + frameLength;
            await this.bitreader.ignore(frameLength);
        }
        // last frame
        const lastFrameLength = await this.bitreader.read(11);
        this.audioLength += lastFrameLength;
        if (this.duration) {
            this.metadata.setFormat('bitrate', this.audioLength / this.duration);
        }
    }
}
