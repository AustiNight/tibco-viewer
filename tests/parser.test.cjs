// Parser tests. Run: npm install && npm test   (uses node:test + jsdom for DOMParser)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const { normalizeModel, mermaidNodeId, mermaidSequenceFromModel } = require('../bwp-parser.js');

const { DOMParser } = new JSDOM('').window;
const parse = (xml) => normalizeModel(new DOMParser().parseFromString(xml, 'text/xml'));
const load = (name) => parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));
const edgeSet = (list) => list.map(t => `${t.from}->${t.to}`).sort();
const JUNK = /^(ProcessInfo|extensionActivity|BWActivity|activityExtension|orderId|sku|quantity|paymentId|amount|currency|shipmentId|weightKg|express)$/;

// Shared invariants for every fixture: no self-loops, no empty endpoints, every endpoint is a
// node, no colliding diagram ids, no junk activities, nothing left unresolved.
function checkInvariants(m) {
  const proc = m.processes[0].name;
  const nodeIds = new Set([...m.activities.map(a => a.id), ...m.containers.map(c => c.id)]);
  for (const e of [...m.transitions, ...m.branches]) {
    assert.ok(e.from && e.to, `edge ${e.id} has both endpoints`);
    assert.notEqual(e.from, e.to, `edge ${e.id} is not a self-loop`);
    assert.notEqual(mermaidNodeId(`${proc}_${e.from}`), mermaidNodeId(`${proc}_${e.to}`), `edge ${e.id} diagram ids differ`);
    assert.ok(nodeIds.has(e.from), `edge source ${e.from} is a node`);
    assert.ok(nodeIds.has(e.to), `edge target ${e.to} is a node`);
  }
  const diagramIds = m.activities.map(a => mermaidNodeId(`${proc}_${a.id}`));
  assert.equal(new Set(diagramIds).size, diagramIds.length, 'activity diagram ids are unique');
  for (const a of m.activities) assert.doesNotMatch(a.name, JUNK, `no junk activity (${a.name})`);
  for (const t of m.transitions) assert.doesNotMatch(t.raw.localName, /^partnerLink/i, 'partner links are never transitions');
  assert.deepEqual(m.warnings, []);
}
const partnerLinks = (m) => m.interfaces.filter(i => i.kind === 'partnerLink').map(i => `${i.name}:${i.direction}`).sort();

test('OrderFulfillment (BW6: partner links, links, conditional choice, catchAll)', () => {
  const m = load('OrderFulfillment.bwp');
  checkInvariants(m);
  assert.deepEqual(m.activities.map(a => a.name).sort(), ['CheckStock', 'InsertOrder', 'LogFailure', 'MapStockRequest',
    'NotifyBackorder', 'ReceiveOrder', 'ReplyConfirmation', 'ReplyFault']);
  assert.deepEqual(edgeSet(m.transitions), ['CheckStock->InsertOrder', 'CheckStock->NotifyBackorder',
    'InsertOrder->ReplyConfirmation', 'LogFailure->ReplyFault', 'MapStockRequest->CheckStock',
    'NotifyBackorder->ReplyConfirmation', 'ReceiveOrder->MapStockRequest'].sort());
  const cond = m.transitions.find(t => t.to === 'InsertOrder').condition;
  assert.match(cond, /available >= /);
  assert.equal(m.transitions.find(t => t.to === 'NotifyBackorder').condition, 'backorder');
  assert.deepEqual(partnerLinks(m), ['InventoryService:reference', 'NotificationService:reference', 'OrderService:service']);
  const os = m.interfaces.find(i => i.name === 'OrderService');
  assert.deepEqual(os.operations, ['submitOrder']);
  assert.deepEqual(os.usedBy.sort(), ['ReceiveOrder', 'ReplyConfirmation', 'ReplyFault']);
  assert.equal(m.interfaces.length, 3, 'only partner links (embedded WSDL operations are type definitions)');
  assert.equal(m.activities.find(a => a.name === 'MapStockRequest').type, 'bw.generalactivities.mapper');
  assert.deepEqual(m.faults.map(f => f.kind), ['catchall']);
  assert.deepEqual(m.branches, []);
});

test('PaymentEventRouter (BW6: pick with onMessage branches, catch)', () => {
  const m = load('PaymentEventRouter.bwp');
  checkInvariants(m);
  assert.deepEqual(edgeSet(m.transitions), ['PostAuthEntry->ReplyAuthorized', 'PostRefundEntry->ReplyRefunded']);
  const names = Object.fromEntries(m.activities.map(a => [a.id, a.name]));
  assert.deepEqual(m.branches.map(b => `${names[b.from]}->${names[b.to]}`).sort(), [
    'PaymentEvent->onMessage PaymentGateway.authorize', 'PaymentEvent->onMessage PaymentGateway.refund',
    'onMessage PaymentGateway.authorize->PostAuthEntry', 'onMessage PaymentGateway.refund->PostRefundEntry'].sort());
  assert.deepEqual(partnerLinks(m), ['LedgerService:reference', 'PaymentGateway:service']);
  assert.deepEqual(m.interfaces.find(i => i.name === 'PaymentGateway').operations, ['authorize', 'refund']);
  assert.equal(m.faults.length, 1);
});

test('ShipmentDispatch (BW6: if/else, scope group as link endpoint with its own catch)', () => {
  const m = load('ShipmentDispatch.bwp');
  checkInvariants(m);
  assert.deepEqual(edgeSet(m.transitions), ['ChooseCarrier->ReplyDispatched', 'LockBins->ConfirmReservation',
    'ReceiveDispatch->ReserveStock', 'ReserveStock->ChooseCarrier', 'ReserveStock->ReplyRejected'].sort());
  assert.equal(m.transitions.find(t => t.to === 'ReplyRejected').condition, 'error');
  assert.deepEqual(m.branches.map(b => `${b.from}->${b.to}:${b.label}`).sort(), [
    "ChooseCarrier->BookExpress:$ReceiveDispatch/express = 'true'", 'ChooseCarrier->BookGround:else'].sort());
  assert.ok(m.containers.some(c => c.id === 'ReserveStock' && c.type === 'scope'));
  assert.deepEqual(partnerLinks(m), ['CarrierAPI:reference', 'DispatchService:service', 'WarehouseService:reference']);
});

test('simplified from/to sample still works (no regression)', () => {
  const m = load('simplified-OrderIntake.bwp');
  checkInvariants(m);
  assert.equal(m.activities.length, 13);
  assert.equal(m.transitions.length, 12);
  assert.ok(m.transitions.every(t => t.kind === 'transition'));
  assert.ok(m.transitions.some(t => t.from === 'StockAvailable' && t.to === 'InsertOrderRow' && t.condition === 'in stock'));
  assert.deepEqual(m.branches, [], 'if branches already drawn by explicit transitions are not duplicated');
  assert.deepEqual(partnerLinks(m), ['InventoryAPI:referenced', 'OrderService:referenced']);
});

test('dangling links and endpoint-less transitions are reported, not drawn', () => {
  const m = parse(`<bpws:process name="p" xmlns:bpws="http://docs.oasis-open.org/wsbpel/2.0/process/executable">
    <bpws:flow name="f"><bpws:links><bpws:link name="L1"/></bpws:links>
      <bpws:empty name="A"><bpws:sources><bpws:source linkName="L1"/></bpws:sources></bpws:empty>
    </bpws:flow>
    <transition from="A"/>
  </bpws:process>`);
  assert.equal(m.transitions.length, 0);
  assert.equal(m.warnings.length, 2);
});

test('BW5-style transitions with child from/to elements', () => {
  const m = parse(`<pd:ProcessDefinition xmlns:pd="http://xmlns.tibco.com/bw/process/2003">
    <pd:activity name="Log"><pd:type>com.tibco.pe.core.WriteToLogActivity</pd:type></pd:activity>
    <pd:activity name="Map"><pd:type>com.tibco.plugin.mapper.MapperActivity</pd:type></pd:activity>
    <pd:transition><pd:from>Log</pd:from><pd:to>Map</pd:to><pd:conditionType>always</pd:conditionType></pd:transition>
  </pd:ProcessDefinition>`);
  assert.deepEqual(edgeSet(m.transitions), ['Log->Map']);
  assert.equal(m.activities.find(a => a.name === 'Map').type, 'com.tibco.plugin.mapper.MapperActivity');
});

// Extra parallel branches as shown in the "Parallel branches" metric (sum of N - 1).
const parallelExtra = (m) => m.parallel.reduce((sum, p) => sum + p.branches - 1, 0);
const seqMessages = (m) => mermaidSequenceFromModel(m).split('\n').filter(l => l.includes('->>'));

test('parallel branches: <links> declarations, conditional/ERROR links and pick/if are not parallelism', () => {
  for (const f of ['OrderFulfillment.bwp', 'PaymentEventRouter.bwp', 'ShipmentDispatch.bwp', 'simplified-OrderIntake.bwp']) {
    const m = load(f);
    assert.deepEqual(m.parallel, [], `${f} has no parallel branches`);
    assert.equal(parallelExtra(m), 0);
  }
});

test('parallel branches: independent flow starts and unconditional forks are counted', () => {
  const m = load('BatchSettlement.bwp');
  checkInvariants(m);
  const summary = m.parallel.map(p => `${p.kind}:${p.at}:${p.branches}`).sort();
  assert.deepEqual(summary, ['flow:flow:2', 'fork:ReceiveBatch:3']);
  assert.equal(parallelExtra(m), 3);
  // A plain BPEL flow without links: every child starts independently.
  const plain = parse(`<bpws:process name="p" xmlns:bpws="http://docs.oasis-open.org/wsbpel/2.0/process/executable">
    <bpws:flow name="f"><bpws:empty name="A"/><bpws:empty name="B"/><bpws:empty name="C"/></bpws:flow></bpws:process>`);
  assert.equal(parallelExtra(plain), 2);
});

test('sequence diagram has no activity cap (61 activities -> 61 messages)', () => {
  const m = load('BatchSettlement.bwp');
  assert.equal(m.activities.length, 61);
  assert.equal(m.transitions.length, 60);
  const msgs = seqMessages(m);
  assert.equal(msgs.length, m.activities.length);
  assert.ok(msgs.some(l => l.includes('ReplyBatchResult')), 'last activity is present');
  assert.ok(msgs.includes('BatchService->>System: ReceiveBatch [receive]'), 'receive comes from the partner link');
  assert.ok(msgs.includes('System->>LedgerService: PostCards02 [invoke]'), 'invoke goes to the partner link');
  assert.ok(msgs.includes('System->>BatchService: ReplyBatchResult [reply]'), 'reply goes back to the partner link');
});

test('sequence diagram covers every activity in every fixture', () => {
  for (const f of ['OrderFulfillment.bwp', 'PaymentEventRouter.bwp', 'ShipmentDispatch.bwp', 'simplified-OrderIntake.bwp']) {
    const m = load(f);
    assert.equal(seqMessages(m).length, m.activities.length, f);
  }
});
