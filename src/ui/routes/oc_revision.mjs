import { createHash } from 'node:crypto';

// Content identity survives restart and changes even for edits that don't advance the simulation clock.
export function ocRevision(graph) {
  return createHash('sha256').update(JSON.stringify(graph)).digest('hex');
}
