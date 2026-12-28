// Starter cards predate the OC graph. Resolve their stable IDs before trying an unambiguous legacy name.
const starter = new Map([['oc_wendy', 'venti'], ['oc_jean', 'jean'], ['oc_diluc', 'diluc']]);
const norm = s => String(s || '').trim().toLowerCase();

export function actorBinding(actor) {
  return Object.hasOwn(actor, 'linkedOcId') ? actor.linkedOcId : starter.get(actor.id) || actor.id;
}

export function bindingTaken(cards, id, exceptId) {
  return cards.some(a => a.id !== exceptId && actorBinding(a) === id);
}

export function matchIdentity(actor, cards, candidates, { requireId = false } = {}) {
  if (!actor) return null;
  const exact = list => list.length === 1 ? list[0] : null;
  const byId = id => candidates.filter(c => c.id && c.id === id);
  if (Object.hasOwn(actor, 'linkedOcId')) return actor.linkedOcId ? exact(byId(actor.linkedOcId)) : null;
  const direct = byId(actor.id);
  if (direct.length) return exact(direct);
  const alias = starter.get(actor.id);
  if (alias) return cards.some(a => a.id === alias) ? null : exact(byId(alias));
  if (requireId || actor.independent) return null;
  const name = norm(actor.name);
  if (!name || cards.filter(a => norm(a.name) === name).length !== 1) return null;
  const result = exact(candidates.filter(c => norm(c.label || c.name) === name));
  if (!result || cards.some(a => a.id === result.id || starter.get(a.id) === result.id)) return null;
  return result;
}
