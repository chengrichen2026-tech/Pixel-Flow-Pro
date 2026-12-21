import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { getNodesBounds, getViewportForBounds } from '@xyflow/react';
import { CANVAS_FIT_OPTIONS, CANVAS_MIN_ZOOM, CANVAS_MAX_ZOOM, DOUBLE_CLICK_ZOOM_FACTOR, ZOOM_STEP, canvasFitOptions, clampZoom, wheelZoomFactor, zoomAt } from '../src/canvas-viewport.ts';

const nodes = [
  {id:'isolated',position:{x:1416,y:256},width:240,height:320},
  ...Array.from({length:39},(_,index)=>({id:`image-${index}`,position:{x:55016+(index%10)*660,y:22948+Math.floor(index/10)*900},width:320,height:320})),
];
const inViewport=(node,view,width,height)=>node.position.x*view.zoom+view.x>=0&&node.position.y*view.zoom+view.y>=0&&(node.position.x+node.width)*view.zoom+view.x<=width&&(node.position.y+node.height)*view.zoom+view.y<=height;

test('distant groups open at the zoom floor with real content visible',()=>{
  for(const [width,height] of [[1860,912],[632,656],[320,600]]){
    const options=canvasFitOptions(nodes,width,height);
    const anchors=nodes.filter(node=>options.nodes.some(anchor=>node.id===anchor.id));
    assert.equal(anchors.length,1);
    assert.notEqual(anchors[0].id,'isolated');
    const view=getViewportForBounds(getNodesBounds(anchors),width,height,options.minZoom,options.maxZoom,options.padding);
    assert.equal(view.zoom,0.05);
    assert.ok(inViewport(anchors[0],view,width,height));
    assert.ok(anchors[0].width*view.zoom>=16);
  }
});

test('fit keeps the full canvas when possible and never shrinks a single huge node past the floor',()=>{
  const pair=nodes.slice(1,3);
  const options=canvasFitOptions(pair,640,480);
  assert.equal(options.nodes,undefined);
  const view=getViewportForBounds(getNodesBounds(pair),640,480,options.minZoom,options.maxZoom,options.padding);
  assert.ok(pair.every(node=>inViewport(node,view,640,480)));
  const giant=[{id:'g',position:{x:-30,y:-10},measured:{width:50000,height:50000}}];
  const giantFit=canvasFitOptions(giant,600,400);
  assert.equal(giantFit.minZoom,0.05);
  assert.equal(giantFit.maxZoom,0.05);
});

test('double click zooms in by 50% independently of the wheel and toolbar step',()=>{
  const point={x:100,y:60};
  const zoomFrom=zoom=>zoomAt({x:0,y:0,zoom},point,DOUBLE_CLICK_ZOOM_FACTOR).zoom;
  assert.equal(zoomFrom(1),1.5);
  assert.equal(zoomFrom(0.5),0.75);
  assert.equal(zoomFrom(1.5),2);
  assert.ok(Math.abs(zoomFrom(CANVAS_MIN_ZOOM)-0.075)<1e-10);
  assert.equal(clampZoom(0.001),0.05);
  assert.equal(ZOOM_STEP,1.1);
});

test('zoom gestures are symmetric, gentle and capped for all wheel units',()=>{
  assert.equal(CANVAS_MAX_ZOOM,2);
  assert.equal(ZOOM_STEP,1.1);
  for(const mac of [true,false]) {
    for(const mode of [0,1,2]) {
      for(const delta of [0.25,3,50,500]) {
        const up=wheelZoomFactor(-delta,mode,mac);
        assert.ok(up>1&&up<=ZOOM_STEP);
        assert.ok(Math.abs(up*wheelZoomFactor(delta,mode,mac)-1)<1e-10);
      }
    }
  }
  assert.ok(wheelZoomFactor(-5,0,true)<2**(5*0.02));
  assert.ok(wheelZoomFactor(-5,0,false)<2**(5*0.002));
  assert.equal(wheelZoomFactor(0,0,true),1);
});

test('clamped gestures keep the point beneath the pointer fixed without drifting at either limit',()=>{
  const pointer={x:470,y:128};
  const view={x:-218,y:32,zoom:0.9};
  for(const factor of [0.01,1.05,20]){
    const next=zoomAt(view,pointer,factor);
    assert.equal(next.zoom,clampZoom(view.zoom*factor));
    for(const k of ['x','y']){
      assert.ok(Math.abs((pointer[k]-view[k])/view.zoom-(pointer[k]-next[k])/next.zoom)<1e-9);
    }
  }
  for(const zoom of [CANVAS_MIN_ZOOM,CANVAS_MAX_ZOOM]){
    const atLimit={...view,zoom};
    assert.equal(zoomAt(atLimit,pointer,zoom===CANVAS_MIN_ZOOM?0.9:1.1),atLimit);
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
  assert.match(app,/maxZoom=\{CANVAS_MAX_ZOOM\}/);
  assert.match(app,/zoomOnDoubleClick=\{false\}/);
  assert.match(fit,/canvasFitOptions\(nodes, width, height\)/);
});
