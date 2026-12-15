/*
 * BusinessWorks process parser.
 *
 * Turns a parsed XML Document (.bwp for BW6 / BPEL, simplified from/to files, BW5-style
 * transitions) into the normalized model the analyzer renders. Runs in the browser
 * (exposes window.BwpParser) and in Node (module.exports) for tests.
 *
 * Model edges come only from real control flow:
 *   - transitions: explicit <transition from= to=> style elements, and BPEL links
 *     (<links><link name=…/></links> paired with <sources><source linkName=…/> and
 *     <targets><target linkName=…/> inside activities).
 *   - branches: structural branches of pick (onMessage/onAlarm) and if/elseif/else.
 * Partner links are service endpoints the process talks to: they are listed in
 * `interfaces` (kind 'partnerLink'), never turned into edges.
 */
(function (root) {
  'use strict';

  const XSD_NS = 'http://www.w3.org/2001/XMLSchema';
  const WSDL_NS = 'http://schemas.xmlsoap.org/wsdl/';
  const GMF_NS = /eclipse\.org\/gmf\/runtime/;

  // BPEL / BW activity element names (lower-case local names).
  const ACTIVITY_TAGS = new Set(['receive', 'reply', 'invoke', 'assign', 'throw', 'rethrow', 'wait', 'empty',
    'pick', 'onmessage', 'onalarm', 'if', 'while', 'repeatuntil', 'foreach', 'exit', 'validate',
    'compensate', 'compensatescope', 'activityextension']);
  const CONTAINER_TAGS = new Set(['sequence', 'flow', 'scope']);
  // Subtrees that hold type definitions or process metadata, never activities.
  const EXCLUDED_SUBTREES = new Set(['types', 'schema', 'definitions', 'processinfo', 'processinterface',
    'processtemplateconfigurations', 'namespaceregistry', 'extensions', 'config', 'diagram', 'documentation']);
  const DEFINITION_SUBTREES = new Set(['types', 'schema', 'definitions']);
  // Declarations and wrappers that are never activities themselves.
  const NON_ACTIVITY_TAGS = new Set(['process', 'partnerlinks', 'partnerlink', 'variables', 'variable', 'links', 'link',
    'sources', 'source', 'targets', 'target', 'condition', 'transitioncondition', 'joincondition',
    'correlations', 'correlation', 'correlationsets', 'correlationset', 'faulthandlers', 'catch', 'catchall',
    'eventhandlers', 'compensationhandler', 'terminationhandler', 'else', 'elseif', 'copy', 'from', 'to',
    'literal', 'query', 'inputbindings', 'inputbinding', 'extensionactivity', 'bwactivity', 'transition', 'edge']);

  function uuid(prefix) { return `${prefix}_${Math.random().toString(36).slice(2, 9)}`; }
  function esc(s) { return String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])); }

  // Mermaid node id for a name. Never truncated: truncation made different nodes (and both
  // ends of an edge) collapse into one id when process names are long package paths.
  function mermaidNodeId(name) {
    return esc(name || '').replace(/[^a-zA-Z0-9_]/g, '_') || uuid('N');
  }

  function normalizeModel(doc) {
    const all = Array.from(doc.getElementsByTagName('*'));
    const local = (n) => ((n && n.localName) || '').toLowerCase();
    const byTag = (name) => all.filter(n => local(n) === name.toLowerCase());
    const kids = (n) => Array.from(n.childNodes || []).filter(c => c.nodeType === 1);
    const attrLocal = (n, name) => {
      if (!n || !n.attributes) return '';
      for (const a of Array.from(n.attributes)) { if ((a.localName || a.name) === name) return a.value; }
      return '';
    };
    const warnings = [];

    const processes = byTag('process').map(p => ({
      id: p.getAttribute('name') || p.getAttribute('id') || uuid('proc'),
      name: p.getAttribute('name') || p.getAttribute('label') || 'Process',
      raw: p
    }));

    function inSubtree(node, set) {
      for (let p = node; p && p.nodeType === 1; p = p.parentNode) {
        if (set.has(local(p))) return true;
        const ns = p.namespaceURI || '';
        if (ns === XSD_NS || ns.indexOf(WSDL_NS) === 0 || GMF_NS.test(ns)) return true;
      }
      return false;
    }
    function isContainer(n) { return CONTAINER_TAGS.has(local(n)) && !inSubtree(n, EXCLUDED_SUBTREES); }
    function isActivity(n) {
      const ln = local(n);
      if (CONTAINER_TAGS.has(ln) || NON_ACTIVITY_TAGS.has(ln)) return false;
      if (inSubtree(n, EXCLUDED_SUBTREES)) return false;
      if (ACTIVITY_TAGS.has(ln) || /activity$/.test(ln)) return true;
      return !!(n.hasAttribute && (n.hasAttribute('type') || n.hasAttribute('activityType')));
    }
    function childText(n, name) {
      const c = kids(n).find(k => local(k) === name);
      return c ? (c.textContent || '').trim() : '';
    }
    function activityType(a) {
      const t = a.getAttribute('type') || a.getAttribute('activityType') || childText(a, 'type');
      if (t) return t;
      const bw = Array.from(a.getElementsByTagName('*')).find(n => local(n) === 'bwactivity');
      if (bw && bw.getAttribute('activityTypeID')) return bw.getAttribute('activityTypeID');
      return local(a);
    }

    // Containers with depth and relationships
    const containers = all.filter(isContainer).map(c => ({
      id: c.getAttribute('name') || c.getAttribute('id') || uuid('cnt'),
      name: c.getAttribute('name') || local(c),
      type: local(c),
      parentProcess: findAncestor(c, 'process')?.getAttribute('name') || null,
      parentContainer: findAncestorAny(c, CONTAINER_TAGS)?.getAttribute('name') || null,
      depth: depthOf(c, CONTAINER_TAGS),
      raw: c
    }));

    const activities = all.filter(isActivity).map(a => {
      const attrs = serializeAttrs(a);
      const partnerLink = a.getAttribute('partnerLink') || a.getAttribute('partnerlink') || '';
      const operation = a.getAttribute('operation') || '';
      const inputVar = a.getAttribute('inputVariable') || a.getAttribute('inputvariable') || a.getAttribute('variable') || '';
      const outputVar = a.getAttribute('outputVariable') || a.getAttribute('outputvariable') || '';
      // Unnamed BPEL elements (onMessage, onAlarm) get a readable name from their endpoint.
      const fallbackName = a.localName + (partnerLink ? ` ${partnerLink}` : '') + (operation ? `.${operation}` : '');
      return {
        id: a.getAttribute('name') || a.getAttribute('id') || uuid('act'),
        name: a.getAttribute('name') || a.getAttribute('label') || fallbackName,
        type: activityType(a),
        parentProcess: findAncestor(a, 'process')?.getAttribute('name') || null,
        parentScope: (findAncestor(a, 'scope')?.getAttribute('name')) || (findAncestor(a, 'sequence')?.getAttribute('name')) || (findAncestor(a, 'flow')?.getAttribute('name')) || null,
        containerDepth: depthOf(a, CONTAINER_TAGS),
        raw: a,
        attrs,
        partnerLink,
        operation,
        inputVar,
        outputVar
      };
    });

    // Map DOM element -> diagram node id (activities first, then containers).
    const idOf = new Map();
    activities.forEach(a => idOf.set(a.raw, a.id));
    containers.forEach(c => { if (!idOf.has(c.raw)) idOf.set(c.raw, c.id); });

    // --- Transitions ---
    const transitions = [];
    // 1) Explicit transitions: <transition from= to=>, BW5 <pd:transition><pd:from>…</pd:from>…, or any from/to pair.
    const attrOrChild = (t, names) => {
      for (const n of names) { const v = t.getAttribute(n); if (v) return v; }
      for (const n of names) { const v = childText(t, n.toLowerCase()); if (v) return v; }
      return '';
    };
    for (const t of all) {
      const ln = local(t);
      const explicit = ln === 'transition' || ln === 'edge' || (t.hasAttribute('from') && t.hasAttribute('to'));
      if (!explicit || inSubtree(t, DEFINITION_SUBTREES)) continue;
      const from = attrOrChild(t, ['from', 'source', 'start', 'fromActivity']);
      const to = attrOrChild(t, ['to', 'target', 'end', 'toActivity']);
      const condType = childText(t, 'conditiontype');
      const condition = t.getAttribute('condition') || t.getAttribute('expr') || childText(t, 'xpath') ||
        (condType && condType.toLowerCase() !== 'always' ? condType : '');
      if (!from || !to) {
        warnings.push(`Transition <${t.localName}> ${t.getAttribute('name') || ''} has no ${!from ? 'source' : 'target'}; not drawn.`);
        continue;
      }
      transitions.push({
        id: t.getAttribute('name') || t.getAttribute('id') || uuid('tr'),
        from, to, condition, conditional: !!condition, kind: 'transition',
        parentProcess: findAncestor(t, 'process')?.getAttribute('name') || null,
        raw: t
      });
    }

    // 2) BPEL links. A link is declared in a flow's <links>; its source/target elements sit in
    //    <sources>/<targets> of the activities it connects. Link names are scoped to the
    //    nearest enclosing flow that declares them.
    function declaringFlow(node, linkName) {
      for (let p = node.parentNode; p && p.nodeType === 1; p = p.parentNode) {
        if (local(p) !== 'flow') continue;
        const decl = kids(p).find(k => local(k) === 'links');
        if (decl && kids(decl).some(l => local(l) === 'link' && l.getAttribute('name') === linkName)) return p;
      }
      return null;
    }
    function ownerOf(endpointEl) {
      // <source>/<target> -> <sources>/<targets> -> owning activity element
      let owner = endpointEl.parentNode && endpointEl.parentNode.parentNode;
      if (owner && local(owner) === 'extensionactivity') owner = kids(owner).find(isActivity) || owner;
      return owner;
    }
    function nodeIdFor(el) {
      if (!el) return '';
      if (idOf.has(el)) return idOf.get(el);
      return el.getAttribute && (el.getAttribute('name') || '') || '';
    }
    const linkEnds = new Map(); // flow element -> Map(linkName -> {sources:[], targets:[]})
    for (const kind of ['source', 'target']) {
      for (const e of byTag(kind)) {
        if (local(e.parentNode) !== kind + 's') continue;
        const name = e.getAttribute('linkName');
        if (!name) continue;
        const flow = declaringFlow(e, name);
        if (!flow) { warnings.push(`Link "${name}" is used by ${nodeIdFor(ownerOf(e)) || 'an activity'} but never declared; not drawn.`); continue; }
        if (!linkEnds.has(flow)) linkEnds.set(flow, new Map());
        const byName = linkEnds.get(flow);
        if (!byName.has(name)) byName.set(name, { sources: [], targets: [] });
        byName.get(name)[kind + 's'].push(e);
      }
    }
    for (const linkEl of byTag('link')) {
      if (local(linkEl.parentNode) !== 'links') continue;
      const flow = linkEl.parentNode.parentNode;
      const name = linkEl.getAttribute('name') || '';
      const ends = (linkEnds.get(flow) && linkEnds.get(flow).get(name)) || { sources: [], targets: [] };
      if (!ends.sources.length || !ends.targets.length) {
        warnings.push(`Link "${name}" has no ${!ends.sources.length ? 'source' : 'target'} activity; not drawn.`);
        continue;
      }
      const linkType = attrLocal(linkEl, 'linkType');
      const label = attrLocal(linkEl, 'label');
      for (const s of ends.sources) {
        const cond = childText(s, 'transitioncondition');
        const condition = cond || label ||
          (linkType === 'ERROR' ? 'error' : linkType === 'SUCCESS_WITH_NO_CONDITION' ? 'otherwise' : '');
        for (const t of ends.targets) {
          // A link only fires unconditionally when it has no transitionCondition and is a plain
          // success link (no linkType, or SUCCESS). Labels are display text, not conditions.
          const conditional = !!cond || (!!linkType && linkType !== 'SUCCESS');
          transitions.push({
            id: name, from: nodeIdFor(ownerOf(s)), to: nodeIdFor(ownerOf(t)), condition, conditional, linkType, kind: 'link',
            parentProcess: findAncestor(linkEl, 'process')?.getAttribute('name') || null,
            raw: linkEl
          });
        }
      }
    }

    // --- Structural branches (pick / if). Drawn dashed; not counted as transitions. ---
    const branches = [];
    function entryIds(el) {
      if (!el) return [];
      const ln = local(el);
      if (ln === 'extensionactivity') return entryIds(kids(el).find(isActivity));
      if (isActivity(el)) return [idOf.get(el)].filter(Boolean);
      if (ln === 'sequence') { const first = kids(el).find(k => isActivity(k) || isContainer(k) || local(k) === 'extensionactivity'); return entryIds(first); }
      if (ln === 'scope') { return entryIds(kids(el).find(k => isActivity(k) || isContainer(k) || local(k) === 'extensionactivity')); }
      if (ln === 'flow') return entryChildren(el).flatMap(entryIds);
      return [];
    }
    // Direct children of a flow that run without waiting for a link (no <targets>).
    function entryChildren(flowEl) {
      const hasTargets = (k) => {
        const inner = local(k) === 'extensionactivity' ? kids(k).find(isActivity) : k;
        return !!(inner && kids(inner).some(c => local(c) === 'targets'));
      };
      return kids(flowEl).filter(k => (isActivity(k) || isContainer(k) || local(k) === 'extensionactivity') && !hasTargets(k));
    }
    const branchBody = (el) => kids(el).find(k => isActivity(k) || isContainer(k) || local(k) === 'extensionactivity');
    for (const a of activities) {
      const ln = local(a.raw);
      const proc = a.parentProcess;
      const add = (toEl, label, direct) => {
        const ids = direct ? [idOf.get(toEl)].filter(Boolean) : entryIds(toEl);
        // Skip when an explicit transition already draws this edge (simplified from/to files).
        ids.filter(to => !transitions.some(t => t.from === a.id && t.to === to)).forEach(to => branches.push({ id: `${a.id}->${to}`, from: a.id, to, label, kind: 'branch', parentProcess: proc }));
      };
      if (ln === 'pick') {
        kids(a.raw).filter(k => local(k) === 'onmessage' || local(k) === 'onalarm').forEach(k =>
          add(k, local(k) === 'onmessage' ? (k.getAttribute('operation') || 'message') : 'alarm', true));
      } else if (ln === 'onmessage' || ln === 'onalarm') {
        add(branchBody(a.raw), '', false);
      } else if (ln === 'if') {
        add(branchBody(a.raw), childText(a.raw, 'condition') || 'then', false);
        kids(a.raw).filter(k => local(k) === 'elseif').forEach(k => add(branchBody(k), childText(k, 'condition') || 'else if', false));
        kids(a.raw).filter(k => local(k) === 'else').forEach(k => add(branchBody(k), 'else', false));
      }
    }

    // --- Parallel branches ---
    // Definition (what the "Parallel branches" metric counts):
    //   a) Independent starts in a BPEL <flow>: direct children (activities, containers or
    //      extensionActivity wrappers) that are not the target of any link start at the same
    //      time. A flow with N such children has N parallel branches. Declarations such as
    //      <links> are not children that run, so they never count.
    //   b) Forks: an activity with N outgoing transitions/links that are unconditional (no
    //      condition, and for BW6 links a SUCCESS or absent linkType) starts N branches at once.
    //      Conditional, "otherwise" and ERROR links are exclusive choices, not parallelism.
    //   pick/if branches are exclusive choices and are not counted.
    // Each entry records `branches` (N >= 2); the metric reports the extra branches, N - 1.
    const parallel = [];
    for (const c of containers) {
      if (c.type !== 'flow') continue;
      const starts = entryChildren(c.raw);
      if (starts.length > 1) parallel.push({ kind: 'flow', at: c.name, branches: starts.length, parentProcess: c.parentProcess });
    }
    const unconditionalOut = new Map();
    for (const t of transitions) {
      if (t.conditional) continue;
      unconditionalOut.set(t.from, (unconditionalOut.get(t.from) || 0) + 1);
    }
    for (const [from, n] of unconditionalOut) {
      if (n > 1) parallel.push({ kind: 'fork', at: from, branches: n, parentProcess: (activities.find(a => a.id === from) || {}).parentProcess || null });
    }

    // --- Interfaces: partner links (service endpoints) plus generic interface-like elements ---
    const interfaces = [];
    const usage = new Map(); // partnerLink name -> activities using it
    for (const a of activities) {
      if (!a.partnerLink) continue;
      if (!usage.has(a.partnerLink)) usage.set(a.partnerLink, []);
      usage.get(a.partnerLink).push(a);
    }
    const declared = new Set();
    for (const pl of byTag('partnerlink')) {
      if (local(pl.parentNode) !== 'partnerlinks') continue;
      const name = pl.getAttribute('name') || 'partnerLink';
      declared.add(name);
      const myRole = pl.getAttribute('myRole') || '';
      const partnerRole = pl.getAttribute('partnerRole') || '';
      const direction = myRole && partnerRole ? 'service + reference' : myRole ? 'service' : partnerRole ? 'reference' : 'unspecified';
      interfaces.push(partnerLinkEntry(name, direction, pl.getAttribute('partnerLinkType') || '', pl));
    }
    // Partner links referenced by activities but not declared (e.g. simplified files).
    for (const name of usage.keys()) {
      if (!declared.has(name)) interfaces.push(partnerLinkEntry(name, 'referenced', '', null));
    }
    function partnerLinkEntry(name, direction, plType, raw) {
      const users = usage.get(name) || [];
      const ops = Array.from(new Set(users.map(u => u.operation).filter(Boolean)));
      const attrs = {};
      if (plType) attrs.partnerLinkType = plType;
      attrs.direction = direction;
      if (ops.length) attrs.operations = ops.join(', ');
      if (users.length) attrs.usedBy = users.map(u => u.name).join(', ');
      return {
        name, type: 'partnerLink', kind: 'partnerLink', direction, partnerLinkType: plType,
        operations: ops, usedBy: users.map(u => u.name), attrs, raw
      };
    }
    all.filter(n => ['interface', 'partner', 'binding', 'endpoint', 'operation'].includes(local(n)) && !inSubtree(n, DEFINITION_SUBTREES))
      .forEach(n => interfaces.push({ name: n.getAttribute('name') || n.localName, type: n.getAttribute('type') || n.localName, kind: 'other', attrs: serializeAttrs(n) }));

    const variables = all.filter(n => ['variable', 'param', 'property', 'global', 'shared'].includes(local(n)) && !inSubtree(n, DEFINITION_SUBTREES)).map(n => ({
      name: n.getAttribute('name') || n.localName,
      scope: findAncestor(n, 'process') ? 'process' : 'global',
      attrs: serializeAttrs(n)
    }));

    const faults = all.filter(n => ['fault', 'catch', 'catchall', 'handler', 'onerror'].includes(local(n))).map(n => ({
      name: n.getAttribute('name') || n.getAttribute('faultName') || n.localName,
      kind: local(n),
      attrs: serializeAttrs(n)
    }));

    // Hierarchical outline per process: containers and activities, looking through wrappers
    // (faultHandlers, catch, else, extensionActivity, …) so nothing nested is hidden.
    const hierarchy = processes.map(p => ({ name: p.name, type: 'process', children: outlineChildren(p.raw) }));

    return { processes, activities, transitions, branches, parallel, interfaces, variables, faults, hierarchy, containers, warnings };

    function outlineChildren(rootEl) {
      const out = [];
      for (const ch of kids(rootEl)) {
        if (inSubtree(ch, EXCLUDED_SUBTREES)) continue;
        if (isContainer(ch)) {
          out.push({ name: ch.getAttribute('name') || local(ch), type: local(ch), children: outlineChildren(ch) });
        } else if (isActivity(ch)) {
          const act = activities.find(a => a.raw === ch);
          out.push({ name: act ? act.name : (ch.getAttribute('name') || ch.localName), type: act ? act.type : local(ch), children: outlineChildren(ch) });
        } else {
          out.push(...outlineChildren(ch));
        }
      }
      return out;
    }
    function depthOf(node, tagSet) {
      let d = 0, p = node.parentNode;
      while (p && p.nodeType === 1) {
        if (tagSet.has(local(p))) d++;
        if (local(p) === 'process') break;
        p = p.parentNode;
      }
      return d;
    }
    function findAncestor(node, localName) { let p = node.parentNode; while (p && p.nodeType === 1) { if (local(p) === localName) return p; p = p.parentNode; } return null; }
    function findAncestorAny(node, set) { let p = node.parentNode; while (p && p.nodeType === 1) { if (set.has(local(p))) return p; p = p.parentNode; } return null; }
    function serializeAttrs(node) { const o = {}; if (!node || !node.attributes) return o; for (const a of Array.from(node.attributes)) { o[a.name] = a.value; } return o; }
  }

  // Sequence diagram: partner links (and other interfaces) are participants, every activity is a
  // message, in document order. No cap: large processes produce large diagrams; if Mermaid cannot
  // render one, the page says so visibly and the full source stays available.
  function mermaidSequenceFromModel(m) {
    const pid = (p) => esc(String(p)).replace(/\s+/g, '_');
    const parts = new Set(['System', ...m.interfaces.map(i => i.name || i.type)]);
    const lines = ['sequenceDiagram'];
    for (const p of parts) lines.push(`participant ${pid(p)} as ${esc(p)}`);
    for (const a of m.activities) {
      let src = 'System', dst = 'System';
      // Inbound messages (receive/onMessage) come from the partner; replies and invokes go to it.
      if (a.partnerLink) {
        const k = ((a.raw && a.raw.localName) || '').toLowerCase();
        if (k === 'receive' || k === 'onmessage') { src = a.partnerLink; } else { dst = a.partnerLink; }
      }
      lines.push(`${pid(src)}->>${pid(dst)}: ${esc(a.name)} [${esc(a.type)}]`);
    }
    if (!m.activities.length) lines.push('Note over System: No activities detected for sequence view');
    return lines.join('\n');
  }

  const api = { normalizeModel, mermaidNodeId, mermaidSequenceFromModel, uuid };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.BwpParser = api;
})(typeof window !== 'undefined' ? window : null);
