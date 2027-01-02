import { resolve } from 'node:path';
import { getMaxMemoryAllocation } from '../common/Allocation.js';
import { parseFile } from '../parseFile.js';
import { FileTagSnapshot, writeFileTags } from './file.js';
/** A local audio file and its parsed metadata. Edit metadata.common before saving. */
export class MediaFile {
    filePath;
    metadata;
    snapshot;
    pendingSave = Promise.resolve();
    constructor(filePath, metadata, framesSkipped, inflateLimit) {
        this.filePath = filePath;
        this.metadata = metadata;
        this.snapshot = new FileTagSnapshot(metadata.common, metadata.native, metadata.format.container, 
        // The warning that chapters are omitted, can be omitted itself
        metadata.quality.warnings.some(({ message }) => /^(Chapter count exceeds the \d+ chapter limit|Warning limit of \d+ exceeded, further warnings are omitted)$/.test(message)), framesSkipped, inflateLimit);
    }
    static async open(filePath, options = {}) {
        const path = resolve(filePath);
        const maxMemoryAllocation = getMaxMemoryAllocation(options);
        // Tells whether frames were skipped, also when the warning on it is omitted
        const inflateBudget = { left: maxMemoryAllocation };
        // The options which `parseFile` uses itself are read by name, as an object can give these through accessors
        const parseOptions = { ...options, maxMemoryAllocation, signal: options.signal, inflateBudget };
        const metadata = await parseFile(path, parseOptions);
        return new MediaFile(path, metadata, !!inflateBudget.exceeded, maxMemoryAllocation);
    }
    /** Apply the current common tags as a patch, in save-call order. */
    save(options) {
        const result = writeFileTags(this.filePath, this.metadata.common, options, this.snapshot, this.pendingSave);
        // A failed save must not prevent later submissions from being written.
        this.pendingSave = result.then(() => undefined, () => undefined);
        return result;
    }
}
