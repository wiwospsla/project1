import { EndOfStreamError } from './stream/Errors.js';
/** Validate a byte length or position before using it in buffer calculations. */
export function validateLength(value, name) {
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new RangeError(`${name} must be a non-negative safe integer`);
    }
}
/** Reject reading backwards from a source without random access. */
export function validateForward(position, currentPosition) {
    if (position < currentPosition) {
        throw new Error('`options.position` must be equal or greater than `tokenizer.position`');
    }
}
/** Return the number of bytes read, rejecting a short read unless `mayBeLess` is set. */
export function checkBytesRead(bytesRead, options) {
    if (!options.mayBeLess && bytesRead < options.length) {
        throw new EndOfStreamError();
    }
    return bytesRead;
}
