import * as common from '../common/Util.js';
/**
 * ADTS/AAC fixed header. The remaining three bytes contain the rest of the frame length.
 * Ref: https://wiki.multimedia.cx/index.php/ADTS
 */
export class AdtsFrameHeader {
    static profiles = ['AAC Main', 'AAC LC', 'AAC SSR', 'AAC LTP'];
    static samplingRates = [
        96000,
        88200,
        64000,
        48000,
        44100,
        32000,
        24000,
        22050,
        16000,
        12000,
        11025,
        8000,
        7350,
        null, // Reserved index 13
        null, // Reserved index 14
        null // Escape index 15
    ];
    static channelCounts = [undefined, 1, 2, 3, 4, 5, 6, 8];
    container;
    codec = 'AAC';
    codecProfile;
    name = 'aac';
    /** Profile as FFmpeg names it: 'LC' */
    profile;
    samplingRate;
    numberOfChannels;
    frameLength;
    headerLength;
    static matches(buf, offset = 0) {
        // MPEG version index 2 or 3, with layer bits 00, identifies ADTS after synchronization.
        return (buf[offset + 1] & 0x16) === 0x10;
    }
    static headerLengthAt(buf, offset) {
        return (buf[offset + 1] & 1) === 0 ? 9 : 7;
    }
    static samplingRateAt(buf, offset) {
        return AdtsFrameHeader.samplingRates[common.getBitAllignedNumber(buf, offset + 2, 2, 4)];
    }
    static channelConfigurationAt(buf, offset) {
        return common.getBitAllignedNumber(buf, offset + 2, 7, 3);
    }
    /** All 13 bits of aac_frame_length are available when counting frames in a lookahead. */
    static frameLengthAt(buf, offset) {
        return ((buf[offset + 3] & 3) << 11) | (buf[offset + 4] << 3) | (buf[offset + 5] >> 5);
    }
    constructor(buf) {
        this.headerLength = AdtsFrameHeader.headerLengthAt(buf, 0);
        this.container = `ADTS/MPEG-${common.isBitSet(buf, 1, 4) ? 2 : 4}`;
        this.codecProfile = AdtsFrameHeader.profiles[common.getBitAllignedNumber(buf, 2, 0, 2)];
        this.profile = this.codecProfile.replace('AAC ', '');
        this.samplingRate = AdtsFrameHeader.samplingRateAt(buf, 0);
        this.numberOfChannels = AdtsFrameHeader.channelCounts[AdtsFrameHeader.channelConfigurationAt(buf, 0)];
        this.frameLength = common.getBitAllignedNumber(buf, 3, 6, 2) << 11;
    }
}
