import { getMaxChapterCount } from './Allocation.js';
/**
 * Set the chapters of a source which holds no ends: a chapter ends where the next one starts.
 * @param chapters Chapters in any order, without an end
 * @param audioEnd Time in seconds at which the last chapter ends, if known
 */
export function setChaptersByStart(metadata, options, chapters, audioEnd) {
    if (chapters.length === 0) {
        return;
    }
    chapters.sort((left, right) => left.start - right.start);
    chapters.forEach((chapter, index) => {
        const end = index + 1 < chapters.length ? chapters[index + 1].start : audioEnd;
        if (end !== undefined && end > chapter.start) {
            chapter.end = end;
        }
    });
    const maxChapterCount = getMaxChapterCount(options);
    if (chapters.length > maxChapterCount) {
        metadata.addWarning(`Chapter count exceeds the ${maxChapterCount} chapter limit`);
        chapters = chapters.slice(0, maxChapterCount);
    }
    metadata.setFormat('chapters', chapters);
}
