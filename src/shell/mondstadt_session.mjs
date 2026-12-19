import { createMondstadtWorldpack } from '../scenarios/mondstadt.mjs';
import {
  PROJECTION_TYPES,
  DEFAULT_ZONES,
  createProjectionSession,
  dispatchCommand,
  observeProjection,
} from '../core/projection_registry.mjs';

export { PROJECTION_TYPES, DEFAULT_ZONES, dispatchCommand, observeProjection };

export function createMondstadtSession(options = {}) {
  return createProjectionSession({
    worldpackFactory: createMondstadtWorldpack,
    options,
    zones: DEFAULT_ZONES,
  });
}
