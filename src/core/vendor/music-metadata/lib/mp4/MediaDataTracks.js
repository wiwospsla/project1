/**
 * The tracks the reading of media data depends on: those which hold images, and the one which holds the chapters.
 * They are resolved on first use and again after {@link reset}, not for each media-data box.
 */
export class MediaDataTracks {
    tracks;
    isImageTrack;
    imageTracks;
    /** Index into {@link imageTracks} of the first track a stream may still read */
    nextImageTrack = 0;
    chapters;
    constructor(tracks, isImageTrack) {
        this.tracks = tracks;
        this.isImageTrack = isImageTrack;
    }
    /** Resolve the tracks again: to call after a track is registered, and for another file */
    reset() {
        this.imageTracks = undefined;
        this.nextImageTrack = 0;
        this.chapters = undefined;
    }
    /** The image tracks, sorted by their first chunk offset */
    getImageTracks() {
        if (!this.imageTracks) {
            this.imageTracks = [...this.tracks.values()]
                .filter(track => this.isImageTrack(track) && track.chunkOffsetTable.length > 0)
                .sort((left, right) => left.chunkOffsetTable[0] - right.chunkOffsetTable[0]);
            this.nextImageTrack = 0;
        }
        return this.imageTracks;
    }
    /**
     * Read the image tracks which start in front of the given offset, for a stream.
     * The position of a stream only advances, so a track behind it can never be read again:
     * the next call starts at the first track which has no picture and is still ahead of the position.
     * @param end - Offset in front of which a track has to start
     * @param getPosition - Gives the position of the stream
     * @param read - Reads the picture of a track, if it can be read
     */
    async readImageTracksBefore(end, getPosition, read) {
        const tracks = this.getImageTracks();
        let next = this.nextImageTrack;
        let pending;
        for (; next < tracks.length && tracks[next].chunkOffsetTable[0] < end; ++next) {
            const track = tracks[next];
            await read(track);
            if (pending === undefined && !track.picture && track.chunkOffsetTable[0] >= getPosition()) {
                pending = next;
            }
        }
        this.nextImageTrack = pending ?? next;
    }
    /** The first text track another track refers to as its chapters */
    getChapterTrack() {
        return this.getChapters().track;
    }
    /** The lowest first chunk offset of the tracks referred to as chapters; infinite without such a track */
    getFirstChapterOffset() {
        return this.getChapters().firstOffset;
    }
    getChapters() {
        if (!this.chapters) {
            this.chapters = { firstOffset: Number.POSITIVE_INFINITY };
            for (const track of this.tracks.values()) {
                for (const id of track.chapterList ?? []) {
                    const chapterTrack = this.tracks.get(id);
                    if (!chapterTrack) {
                        continue;
                    }
                    this.chapters.firstOffset = Math.min(this.chapters.firstOffset, chapterTrack.chunkOffsetTable[0] ?? Number.POSITIVE_INFINITY);
                    if (!this.chapters.track &&
                        chapterTrack !== track &&
                        (!chapterTrack.handler || ['text', 'sbtl'].includes(chapterTrack.handler.handlerType))) {
                        this.chapters.track = chapterTrack;
                    }
                }
            }
        }
        return this.chapters;
    }
}
