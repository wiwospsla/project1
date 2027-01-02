/**
 * Node.js metadata writing implementation, exported through the package root.
 */
import { writeFileTags } from './file.js';
// The same in Node.js and in a browser
export { planUpdate, updateBlob, updateBuffer } from './browser.js';
export * from './public.js';
/**
 * Update tags in an audio file.
 *
 * The file is read with random access, the metadata section is rebuilt, and
 * the audio payload is copied in chunks. By default the result is written to a
 * temporary file and atomically renamed into place.
 */
export async function updateFile(filePath, patch, options = {}) {
    return writeFileTags(filePath, patch, options);
}
