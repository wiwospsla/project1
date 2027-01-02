import { VorbisPictureToken } from './Vorbis.js';
/**
 * Add a Vorbis comment, read from Ogg or FLAC.
 * A base64 picture is decoded, or skipped with a warning if it is malformed.
 */
export async function addVorbisTag(metadata, options, id, value) {
    if (id === 'METADATA_BLOCK_PICTURE' && typeof value === 'string') {
        if (options.skipCovers) {
            return;
        }
        try {
            value = VorbisPictureToken.fromBase64(value);
        }
        catch (error) {
            if (typeof error === 'object' && error !== null && 'name' in error && error.name === 'InvalidCharacterError') {
                metadata.addWarning('Invalid base64 in METADATA_BLOCK_PICTURE; picture skipped');
                return;
            }
            if (error instanceof RangeError) {
                metadata.addWarning(`Malformed METADATA_BLOCK_PICTURE; picture skipped: ${error.message}`);
                return;
            }
            throw error;
        }
    }
    await metadata.addTag('vorbis', id, value);
}
