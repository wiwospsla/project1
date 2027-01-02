import { UnexpectedFileContentError } from '../ParseError.js';
import { countMetadataEntries, getMaxTotalEntries, getMaxWarnings } from './Allocation.js';
import { CommonMetadataBuilder, createCommonMetadata } from './CommonMetadataBuilder.js';
import { isTrackTag } from './GenericTagTypes.js';
import { normalizeBitrate } from './TrackInfo.js';
import { toNativeTyped } from './Util.js';
/**
 * Provided to the parser to update the metadata result.
 * Responsible for notifying observers synchronously after updates.
 */
export class MetadataCollector {
    format = {
        tagTypes: [],
        trackInfo: []
    };
    native = {};
    get nativeTyped() {
        return toNativeTyped(this.native);
    }
    quality = {
        warnings: []
    };
    common;
    playbackDuration;
    builder;
    /** Tags of a track, by the technical description of that track */
    trackTags = new Map();
    opts;
    /** Entries retained by all tags together */
    entryCount = 0;
    /** The limits are read once, not for each tag or warning */
    maxTotalEntries;
    maxWarnings;
    constructor(opts) {
        this.opts = opts;
        this.maxTotalEntries = getMaxTotalEntries(opts ?? {});
        this.maxWarnings = getMaxWarnings(opts ?? {});
        this.builder = new CommonMetadataBuilder({
            addWarning: warning => this.addWarning(warning),
            reserveEntries: count => this.reserveEntries(count),
            onCommonTag: ({ id, value }) => this.opts?.observer?.({ metadata: this, tag: { type: 'common', id, value } })
        }, opts ?? {});
        this.common = this.builder.common;
    }
    /**
     * @returns {boolean} true if one or more tags have been found
     */
    hasAny() {
        return Object.keys(this.native).length > 0;
    }
    addStreamInfo(streamInfo) {
        if (normalizeBitrate(streamInfo.bitrate) === undefined) {
            delete streamInfo.bitrate;
        }
        const limit = this.maxTotalEntries;
        if (this.format.trackInfo.length >= limit) {
            throw new UnexpectedFileContentError('metadata', `Track count exceeds limit ${limit}`);
        }
        this.format.trackInfo.push(streamInfo);
    }
    addTrackTags(track, tagType, tags, toMappedId) {
        // A tag of a track can be a tag of the file as well: do not repeat its warning
        const reported = new Set(this.quality.warnings.map(({ message }) => message));
        const builder = new CommonMetadataBuilder({
            addWarning: warning => {
                if (!reported.has(warning)) {
                    reported.add(warning);
                    this.addWarning(warning);
                }
            },
            accepts: isTrackTag,
            reserveEntries: count => this.reserveEntries(count)
        }, this.opts ?? {});
        for (const tag of tags) {
            const id = toMappedId ? toMappedId(tag) : tag.id;
            if (id !== undefined) {
                builder.addTag(tagType, id, tag.value);
            }
        }
        this.trackTags.set(track, { common: builder.common, native: { [tagType]: tags } });
    }
    /** Tracks as found so far, composed on each access: parsers complete the technical description afterwards */
    get tracks() {
        return this.format.trackInfo.map(track => {
            const { tags: _tags, comment: _comment, description: _description, ...info } = track;
            return { ...info, ...(this.trackTags.get(track) ?? { common: createCommonMetadata(), native: {} }) };
        });
    }
    setFormat(key, value) {
        // Objects may have been mutated in place, so only skip unchanged primitives.
        if ((value === null || typeof value !== 'object') && Object.is(this.format[key], value)) {
            return;
        }
        // Allow internal writes while preserving each property's value type.
        this.format[key] = value;
        if (key === 'chapters') {
            // Keep the legacy format field while exposing writable, container-neutral metadata.
            this.common.chapters = this.format.chapters;
            this.opts?.observer?.({ metadata: this, tag: { type: 'common', id: 'chapters', value } });
        }
        if (this.opts?.observer) {
            this.opts.observer({ metadata: this, tag: { type: 'format', id: key, value } });
        }
    }
    setAudioCodec(codec) {
        const current = this.format.audioCodec;
        // Parsers set the codec for each frame: leave an unchanged codec as it is
        if (Object.keys(codec).every(key => current?.[key] === codec[key])) {
            return;
        }
        const merged = { ...current, ...codec };
        for (const key of Object.keys(merged)) {
            if (merged[key] === undefined) {
                delete merged[key];
            }
        }
        this.setFormat('audioCodec', Object.keys(merged).length > 0 ? merged : undefined);
    }
    setAudioOnly() {
        this.setFormat('hasAudio', true);
        this.setFormat('hasVideo', false);
    }
    registerTagType(tagType) {
        if (!this.format.tagTypes.includes(tagType)) {
            this.format.tagTypes.push(tagType);
        }
    }
    async addTag(tagType, tagId, value) {
        this.addNativeTag(tagType, tagId, value);
        this.builder.addTag(tagType, tagId, value);
    }
    reserveTagValue(value) {
        this.reserveEntries(countMetadataEntries(value));
    }
    addNativeTag(tagType, tagId, value) {
        this.reserveEntries(countMetadataEntries(value));
        if (!this.native[tagType]) {
            this.registerTagType(tagType);
            this.native[tagType] = [];
        }
        this.native[tagType].push({ id: tagId, value });
    }
    reserveEntries(count) {
        const limit = this.maxTotalEntries;
        this.entryCount += count;
        if (this.entryCount > limit) {
            throw new UnexpectedFileContentError('metadata', `Total metadata entry count exceeds limit ${limit}`);
        }
    }
    addWarning(warning) {
        const { warnings } = this.quality;
        if (warnings.length < this.maxWarnings) {
            warnings.push({ message: warning });
        }
        else if (warnings.length === this.maxWarnings) {
            warnings.push({ message: `Warning limit of ${this.maxWarnings} exceeded, further warnings are omitted` });
        }
    }
    async postMap(tagType, tag) {
        this.builder.mapCommon(tagType, tag);
    }
    /**
     * Convert native tags to common tags
     * @returns {IAudioMetadata} Native + common tags
     */
    toCommonMetadata() {
        return {
            format: this.format,
            native: this.native,
            get nativeTyped() {
                return toNativeTyped(this.native);
            },
            quality: this.quality,
            common: this.common,
            tracks: this.tracks
        };
    }
}
