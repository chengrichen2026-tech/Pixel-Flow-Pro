import assert from 'node:assert/strict';
import test from 'node:test';
import { finishedPositions, reposition } from '../src/domain/canvas-move.ts';
import { useStore } from '../src/store.ts';
import { db } from '../src/db.ts';

function graphFixture() {
  const nodes = Array.from({length:10}, (_,i)=>({
    id:String(i), kind:i===0?'task':'result', position:{x:i*400,y:100},
    ...(i===0 ? {status:'generating'} : {assetId:'asset-'+i,taskId:'0'})
  }));
  const edges=nodes.slice(1).map(node=>({id:'e'+node.id,source:'0',target:node.id,kind:'output'}));
  nodes.push({id:'container',kind:'image_container',items:[],position:{x:400,y:500}});
  return {nodes,edges};
}

function change(id,x,y,dragging) { return {id,type:'position',position:{x,y},dragging}; }
function moveTo(y) {
  return finishedPositions(Array.from({length:10},(_,i)=>change(String(i),i*400,y,false)));
}

test('drag previews, selection and measurements never trigger a position commit',()=>{
  assert.equal(finishedPositions([change('a',1,1,true),{type:'select',id:'b',selected:true},
    {type:'dimensions',id:'a'},{id:'b',type:'position'},change('bad',NaN,0)]).size,0);
  const positions=finishedPositions([change('a',3,1,false),change('b',9,2),change('a',4.5,-0.25,false)]);
  assert.deepEqual([...positions],[['a',{x:4.5,y:-0.25}],['b',{x:9,y:2}]]);
});

test('missing or stationary nodes do not create a partial move or undo entry',()=>{
  const graph=graphFixture(), positions=moveTo(100);
  positions.set('gone',{x:1,y:2});
  const result=reposition(graph,positions);
  assert.equal(result.graph,graph);
  assert.equal(result.previous.size,0);
});

function fixture(t) {
  const original=useStore.getState();
  const project={id:'p',graph:graphFixture()};
  const selected=project.graph.nodes.slice(0,10).map(n=>n.id);
  useStore.setState({project,selected,undoHistory:[]});
  const harness={stored:structuredClone(project),writes:[],transactions:0};
  t.mock.method(db,'transaction',async(_mode,_table,callback)=>{harness.transactions++;return callback()});
  t.mock.method(db.projects,'get',async()=>structuredClone(harness.stored));
  t.mock.method(db.projects,'put',async next=>{
    harness.stored=structuredClone(next);
    harness.writes.push(harness.stored);
  });
  t.after(()=>useStore.setState(original,true));
  return harness;
}

test('ten nodes move in one write, retain edges over a container and undo only their positions',async t=>{
  const h=fixture(t);
  const store=useStore.getState();
  await store.moveNodes(moveTo(500));
  assert.equal(h.transactions,1);
  assert.equal(h.writes.length,1);
  assert.equal(useStore.getState().undoHistory.length,1);
  assert.ok(h.stored.graph.nodes.slice(0,10).every(n=>n.position.y===500));
  assert.deepEqual(h.stored.graph.nodes.at(-1),store.project.graph.nodes.at(-1));
  assert.deepEqual(h.stored.graph.edges,store.project.graph.edges);
  h.stored.graph.nodes[0].status='completed';
  h.stored.graph.nodes.push({id:'new',kind:'result',position:{x:42,y:12}});
  await store.restoreDeleted();
  assert.equal(useStore.getState().undoHistory.length,0);
  assert.equal(h.stored.graph.nodes[0].status,'completed');
  assert.equal(h.stored.graph.nodes.at(-1).id,'new');
  assert.ok(h.stored.graph.nodes.slice(0,10).every(n=>n.position.y===100));
  assert.deepEqual(useStore.getState().selected,store.selected);
});

test('rapid consecutive drops and immediate undo are ordered, no extra undo for a no-op',async t=>{
  const h=fixture(t), store=useStore.getState();
  await Promise.all([store.moveNodes(moveTo(80)),store.moveNodes(moveTo(90)),store.moveNodes(moveTo(90)),store.restoreDeleted()]);
  assert.deepEqual(h.writes.map(p=>p.graph.nodes[1].position.y),[80,90,80]);
  await store.restoreDeleted();
  assert.equal(h.stored.graph.nodes[1].position.y,100);
  assert.equal(useStore.getState().undoHistory.length,0);
});

test('single image drops still use the image container path',async t=>{
  const h=fixture(t), move=t.mock.fn(async()=>{});
  useStore.setState({moveImageToContainer:move});
  await useStore.getState().moveNode('1',{x:400,y:500});
  assert.deepEqual(move.mock.calls[0].arguments,['1','container']);
  assert.equal(h.writes.length,0);
});

test('an in-flight drop cannot switch the user back to the previous project',async t=>{
  const h=fixture(t);
  const move=useStore.getState().moveNodes(moveTo(800));
  useStore.setState({project:{id:'elsewhere',graph:graphFixture()}});
  await move;
  assert.equal(useStore.getState().project.id,'elsewhere');
  assert.equal(h.stored.graph.nodes[0].position.y,800);
});
