// story_graph_vendor.js - Cytoscape 3.35.1 + Dagre 3.1.5 causal graph engine adapter.
// Detects window.cytoscape & window.dagre globals loaded via defer <script> tags.
// Returns null whenever either vendor global is missing so callers gracefully fall back to SVG.

export const DEFAULT_NODE_W = 168;
export const DEFAULT_NODE_H = 68;
export const DEFAULT_PAD_X = 48;
export const DEFAULT_PAD_Y = 48;

export function getStoryGraphVendors(win = typeof window !== 'undefined' ? window : null) {
  const target = win || (typeof window !== 'undefined' ? window : null);
  if (!target) return null;
  const cytoscape = target.cytoscape || (typeof window !== 'undefined' ? window.cytoscape : null);
  const dagre = target.dagre || (typeof window !== 'undefined' ? window.dagre : null);
  if (typeof cytoscape !== 'function') return null;
  if (!dagre || typeof dagre.layout !== 'function' || !dagre.graphlib?.Graph) return null;
  return { cytoscape, dagre };
}

export function computeDagreStoryLayout(facts = [], links = [], opts = {}) {
  const vendors = opts.vendors !== undefined ? opts.vendors : getStoryGraphVendors(opts.window);
  if (!vendors) return null;
  const { dagre } = vendors;
  const nodeW = Number(opts.nodeWidth) > 0 ? Number(opts.nodeWidth) : DEFAULT_NODE_W;
  const nodeH = Number(opts.nodeHeight) > 0 ? Number(opts.nodeHeight) : DEFAULT_NODE_H;
  const padX = Number.isFinite(Number(opts.padX)) ? Number(opts.padX) : DEFAULT_PAD_X;
  const padY = Number.isFinite(Number(opts.padY)) ? Number(opts.padY) : DEFAULT_PAD_Y;

  const list = Array.isArray(facts) ? facts : [];
  const edgeList = Array.isArray(links) ? links : [];
  if (!list.length) {
    return { pos: new Map(), width: 520, height: 250, edgePoints: new Map(), engine: 'dagre' };
  }

  const g = new dagre.graphlib.Graph({ multigraph: false, compound: false });
  g.setGraph({
    rankdir: opts.rankdir || 'LR',
    nodesep: Number(opts.nodesep) > 0 ? Number(opts.nodesep) : 36,
    ranksep: Number(opts.ranksep) > 0 ? Number(opts.ranksep) : 64,
    marginx: padX,
    marginy: padY,
    acyclicer: 'greedy',
    ranker: opts.ranker || 'network-simplex',
  });
  g.setDefaultEdgeLabel(() => ({}));

  const idSet = new Set();
  for (const f of list) {
    if (!f || !f.id) continue;
    const id = String(f.id);
    idSet.add(id);
    g.setNode(id, { width: nodeW, height: nodeH });
  }
  const seenEdges = new Set();
  for (const l of edgeList) {
    if (!l || !l.from || !l.to) continue;
    const from = String(l.from);
    const to = String(l.to);
    if (from === to || !idSet.has(from) || !idSet.has(to)) continue;
    const key = `${from}\0${to}`;
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);
    g.setEdge(from, to, { minlen: 1, weight: 1 });
  }

  try {
    dagre.layout(g);
  } catch {
    return null;
  }

  const pos = new Map();
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const f of list) {
    if (!f || !f.id) continue;
    const n = g.node(String(f.id));
    if (!n || !Number.isFinite(n.x) || !Number.isFinite(n.y)) continue;
    const x = n.x - nodeW / 2;
    const y = n.y - nodeH / 2;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + nodeW);
    maxY = Math.max(maxY, y + nodeH);
    pos.set(f.id, {
      x,
      y,
      cx: n.x,
      cy: n.y,
      rank: Number.isFinite(n.rank) ? n.rank : 0,
      col: Number.isFinite(n.rank) ? n.rank : 0,
      row: Number.isFinite(n.order) ? n.order : 0,
    });
  }
  if (!pos.size) return null;

  const shiftX = Number.isFinite(minX) ? padX - minX : 0;
  const shiftY = Number.isFinite(minY) ? padY - minY : 0;
  if (shiftX !== 0 || shiftY !== 0) {
    for (const p of pos.values()) {
      p.x += shiftX;
      p.y += shiftY;
      p.cx += shiftX;
      p.cy += shiftY;
    }
  }

  const edgePoints = new Map();
  for (const l of edgeList) {
    if (!l || !l.id) continue;
    const e = g.edge(String(l.from), String(l.to));
    if (!e || !Array.isArray(e.points)) continue;
    edgePoints.set(l.id, e.points.map((pt) => ({ x: pt.x + shiftX, y: pt.y + shiftY })));
  }

  const width = Math.max(520, Math.ceil((maxX - minX) + padX * 2));
  const height = Math.max(250, Math.ceil((maxY - minY) + padY * 2));
  return { pos, width, height, edgePoints, engine: 'dagre' };
}

export function initStoryGraphCytoscape(container, config = {}) {
  const vendors = config.vendors !== undefined ? config.vendors : getStoryGraphVendors(config.window);
  if (!vendors || !container) return null;
  const { cytoscape } = vendors;

  const facts = Array.isArray(config.facts) ? config.facts : [];
  const links = Array.isArray(config.links) ? config.links : [];
  const layout = config.layout || computeDagreStoryLayout(facts, links, {
    vendors,
    nodeWidth: config.nodeWidth,
    nodeHeight: config.nodeHeight,
    padX: config.padX,
    padY: config.padY,
  });
  if (!layout || !layout.pos) return null;

  const nodeW = Number(config.nodeWidth) > 0 ? Number(config.nodeWidth) : DEFAULT_NODE_W;
  const nodeH = Number(config.nodeHeight) > 0 ? Number(config.nodeHeight) : DEFAULT_NODE_H;
  const linkColors = config.linkColors || {};
  const formatNodeLabel = typeof config.formatNodeLabel === 'function'
    ? config.formatNodeLabel
    : (f) => String(f.fact || f.id || '');
  const formatEdgeLabel = typeof config.formatEdgeLabel === 'function'
    ? config.formatEdgeLabel
    : (l) => String(l.kind || '');
  const cycleSet = config.cycleSet instanceof Set ? config.cycleSet : new Set();
  const invertedSet = config.invertedSet instanceof Set ? config.invertedSet : new Set();
  const temporalSet = config.temporalSet instanceof Set ? config.temporalSet : new Set();
  const matchIds = config.matchIds instanceof Set ? config.matchIds : null;
  const hasQuery = Boolean(config.query);
  const selectedFactId = config.selectedFactId || '';
  const selectedLinkId = config.selectedLinkId || '';
  const isAuthor = Boolean(config.isAuthor);

  const elements = [];
  for (const f of facts) {
    const p = layout.pos.get(f.id);
    if (!p) continue;
    const classes = [`vis-${f.visibility || 'public'}`];
    if (f.id === selectedFactId) classes.push('is-selected');
    if (cycleSet.has(f.id)) classes.push('is-cycle');
    if (hasQuery && matchIds) classes.push(matchIds.has(f.id) ? 'is-match' : 'is-dim');
    elements.push({
      group: 'nodes',
      data: {
        id: String(f.id),
        label: formatNodeLabel(f),
        visibility: f.visibility || 'public',
        tick: f.tick ?? 0,
      },
      position: { x: p.cx, y: p.cy },
      classes: classes.join(' '),
    });
  }
  const factIdSet = new Set(facts.map((f) => String(f.id)));
  for (const l of links) {
    if (!factIdSet.has(String(l.from)) || !factIdSet.has(String(l.to))) continue;
    const classes = [];
    if (l.id === selectedLinkId) classes.push('is-selected');
    if (invertedSet.has(l.id)) classes.push('is-inverted');
    if (isAuthor && temporalSet.has(l.id)) classes.push('is-temporal-reversed');
    if (l.visibility && l.visibility !== 'public') classes.push('is-private');
    if (hasQuery && matchIds && !matchIds.has(l.from) && !matchIds.has(l.to)) classes.push('is-dim');
    elements.push({
      group: 'edges',
      data: {
        id: String(l.id),
        source: String(l.from),
        target: String(l.to),
        kind: l.kind || 'causes',
        label: formatEdgeLabel(l),
        color: linkColors[l.kind] || '#1d5b7a',
      },
      classes: classes.join(' '),
    });
  }

  let cy;
  try {
    cy = cytoscape({
      container,
      elements,
      layout: { name: 'preset', fit: false },
      minZoom: 0.4,
      maxZoom: 2.6,
      wheelSensitivity: 0.25,
      userZoomingEnabled: true,
      userPanningEnabled: true,
      boxSelectionEnabled: false,
      autoungrabify: false,
      style: [
        {
          selector: 'node',
          style: {
            width: nodeW,
            height: nodeH,
            shape: 'round-rectangle',
            label: 'data(label)',
            'text-wrap': 'wrap',
            'text-max-width': nodeW - 18,
            'text-valign': 'center',
            'text-halign': 'center',
            'font-size': 11,
            'font-weight': 500,
            color: '#e8edf2',
            'background-color': '#1d222a',
            'border-width': 1.5,
            'border-color': '#6c9bd2',
          },
        },
        {
          selector: 'node.vis-restricted',
          style: { 'background-color': '#262d38', 'border-color': '#e0b36a' },
        },
        {
          selector: 'node.vis-author',
          style: { 'background-color': '#311d1a', 'border-color': '#f4b4a8', 'border-style': 'dashed' },
        },
        {
          selector: 'node.is-cycle',
          style: { 'border-color': '#f4b4a8', 'border-width': 2.5 },
        },
        {
          selector: 'node.is-selected',
          style: { 'border-color': '#9fd6c2', 'border-width': 3, 'background-color': '#1a2b25' },
        },
        {
          selector: 'node.is-match',
          style: { 'border-color': '#9fd6c2', 'border-width': 2.5 },
        },
        {
          selector: 'node.is-dim',
          style: { opacity: 0.28 },
        },
        {
          selector: 'edge',
          style: {
            width: 2,
            'curve-style': 'bezier',
            'line-color': 'data(color)',
            'target-arrow-color': 'data(color)',
            'target-arrow-shape': 'triangle',
            'arrow-scale': 0.9,
            label: 'data(label)',
            'font-size': 10,
            color: '#e8edf2',
            'text-background-color': '#14171c',
            'text-background-opacity': 0.92,
            'text-background-padding': 2,
            'text-rotation': 'none',
          },
        },
        {
          selector: 'edge.is-inverted, edge.is-private',
          style: { 'line-style': 'dashed' },
        },
        {
          selector: 'edge.is-temporal-reversed',
          style: { 'line-color': '#a82e24', 'target-arrow-color': '#a82e24', width: 2.6 },
        },
        {
          selector: 'edge.is-selected',
          style: { width: 3.4 },
        },
        {
          selector: 'edge.is-dim',
          style: { opacity: 0.2 },
        },
      ],
    });
  } catch {
    return null;
  }

  if (typeof config.onSelectNode === 'function') {
    cy.on('tap', 'node', (evt) => config.onSelectNode(evt.target.id(), evt));
  }
  if (typeof config.onSelectEdge === 'function') {
    cy.on('tap', 'edge', (evt) => config.onSelectEdge(evt.target.id(), evt));
  }
  if (typeof config.onDragNodeEnd === 'function') {
    cy.on('dragfree', 'node', (evt) => {
      const p = evt.target.position();
      config.onDragNodeEnd(evt.target.id(), { x: p.x, y: p.y }, evt);
    });
  }
  if (typeof config.onViewportChange === 'function') {
    cy.on('zoom pan', () => {
      const pan = cy.pan();
      config.onViewportChange({ zoom: cy.zoom(), panX: pan.x, panY: pan.y });
    });
  }

  if (Number.isFinite(Number(config.zoom)) && Number(config.zoom) > 0) {
    cy.zoom(Math.max(0.4, Math.min(2.6, Number(config.zoom))));
  }
  if (config.fitOnInit !== false && !config.zoom) {
    cy.fit(undefined, 24);
  } else if (Number.isFinite(Number(config.panX)) && Number.isFinite(Number(config.panY))) {
    cy.pan({ x: Number(config.panX), y: Number(config.panY) });
  }

  return {
    engine: 'cytoscape+dagre',
    cy,
    layout,
    focusNode(id, minZoom = 1.15) {
      const node = cy.getElementById(String(id));
      if (!node || !node.length) return false;
      cy.zoom(Math.max(minZoom, cy.zoom()));
      cy.center(node);
      return true;
    },
    setZoom(nextZoom) {
      const z = Math.max(0.4, Math.min(2.6, Number(nextZoom) || 1));
      const ext = cy.extent();
      cy.zoom({ level: z, position: { x: (ext.x1 + ext.x2) / 2, y: (ext.y1 + ext.y2) / 2 } });
      return cy.zoom();
    },
    fit() {
      cy.fit(undefined, 24);
      return cy.zoom();
    },
    applySearch(query, matchSet) {
      const hasQ = Boolean(String(query || '').trim());
      cy.nodes().forEach((n) => {
        const hit = !hasQ || matchSet.has(n.id());
        n.toggleClass('is-dim', hasQ && !hit);
        n.toggleClass('is-match', hasQ && hit);
      });
      cy.edges().forEach((e) => {
        const dim = hasQ && !matchSet.has(e.source().id()) && !matchSet.has(e.target().id());
        e.toggleClass('is-dim', dim);
      });
    },
    destroy() {
      try {
        cy.destroy();
      } catch {
        // Ignore teardown errors when container is already detached.
      }
    },
  };
}

export function createStoryGraphController(facts = [], links = [], opts = {}) {
  const layout = computeDagreStoryLayout(facts, links, opts);
  if (!layout) return null;
  return {
    engine: 'cytoscape+dagre',
    layout,
    mount(container, mountOpts = {}) {
      return initStoryGraphCytoscape(container, {
        ...opts,
        ...mountOpts,
        facts,
        links,
        layout,
      });
    },
  };
}
