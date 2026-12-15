import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { getNodesBounds, getViewportForBounds } from '@xyflow/react';
import { CANVAS_FIT_OPTIONS, CANVAS_MIN_ZOOM } from '../src/canvas-viewport.ts';

const nodes = [
  {id:'isolated',position:{x:1416,y:256},width:240,height:320},
  ...Array.from({length:39},(_,index)=>({id:`image-${index}`,position:{x:55016+(index%10)*660,y:22948+Math.floor(index/10)*900},width:320,height:320})),
];
const inViewport=(node,view,width,height)=>node.position.x*view.zoom+view.x>=0&&node.position.y*view.zoom+view.y>=0&&(node.position.x+node.width)*view.zoom+view.x<=width&&(node.position.y+node.height)*view.zoom+view.y<=height;

test('refresh fits every image when an isolated node is 60000 canvas units away',()=>{
  for(const [width,height] of [[1860,912],[632,656],[320,600]]){
    const bounds=getNodesBounds(nodes);
    const view=getViewportForBounds(bounds,width,height,CANVAS_MIN_ZOOM,CANVAS_FIT_OPTIONS.maxZoom,CANVAS_FIT_OPTIONS.padding);
    assert.ok(view.zoom<0.15);
    assert.ok(nodes.every(node=>inViewport(node,view,width,height)));
  }
});

test('ordinary canvases keep their normal opening scale',()=>{
  const compact=[{id:'one',position:{x:600,y:220},width:320,height:320}];
  const view=getViewportForBounds(getNodesBounds(compact),1860,912,CANVAS_MIN_ZOOM,CANVAS_FIT_OPTIONS.maxZoom,CANVAS_FIT_OPTIONS.padding);
  assert.equal(view.zoom,1);
  assert.ok(inViewport(compact[0],view,1860,912));
});

test('project fitting waits for the current measured nodes and does not refit on edits',async()=>{
  const app=await readFile(new URL('../src/App.tsx',import.meta.url),'utf8');
  const fit=app.slice(app.indexOf('function ProjectFit'),app.indexOf('function CanvasSwitcher'));
  assert.match(fit,/useNodesInitialized\(\)/);
  assert.match(fit,/!viewportInitialized\|\|!initialized/);
  assert.match(fit,/node\.data\.projectId!==projectId/);
  assert.match(fit,/fittedProject\.current===projectId/);
  assert.ok(fit.indexOf('fittedProject.current=projectId')<fit.indexOf('void fitView('));
  assert.match(fit,/useEffect\(\(\)=>\{fittedProject\.current=null\},\[projectId\]\)/);
  assert.doesNotMatch(fit,/setTimeout|requestAnimationFrame/);
  assert.match(app,/minZoom=\{CANVAS_MIN_ZOOM\}/);
  assert.match(app,/fitViewOptions=\{CANVAS_FIT_OPTIONS\}/);
});
