"use client";

import { Fragment } from "react";

type Point = [number, number, number];
const project = ([x, y, z]: Point) => [325 + (x - y) * 26, 125 + (x + y) * 12 - z * 27];
const points = (...vertices: Point[]) => vertices.map(p => project(p).join(",")).join(" ");

function Block({ x, y, z = 0, w, d, h, colors }: {
  x: number; y: number; z?: number; w: number; d: number; h: number; colors: string[];
}) {
  const a: Point = [x, y, z + h], b: Point = [x+w, y, z+h], c: Point = [x+w, y+d, z+h], e: Point = [x, y+d, z+h];
  return <g strokeLinejoin="round" strokeWidth=".65" stroke="#334443">
    <polygon points={points(b,c,[x+w,y+d,z],[x+w,y,z])} fill={colors[2]} />
    <polygon points={points(e,c,[x+w,y+d,z],[x,y+d,z])} fill={colors[1]} />
    <polygon points={points(a,b,c,e)} fill={colors[0]} />
  </g>;
}

const steel = ["#bdd0cb","#78918a","#536a64"];
const rail = ["#dedfd1","#b6bda9","#8e9c89"];
const wood = ["#e5c890","#c69b60","#ae804d"];
const orange = ["#ff955a","#f56b36","#d8542b"];
function Carton({x,y,z,active=false}:{x:number;y:number;z:number;active?:boolean}) {
  return <g><Block x={x} y={y} z={z} w={1.18} d={.92} h={.88} colors={active?orange:wood}/>
    <polygon fill={active?"#ffe6c6":"#f4ddb0"} points={points([x+.48,y,z+.884],[x+.67,y,z+.884],[x+.67,y+.92,z+.884],[x+.48,y+.92,z+.884])}/>
    <polygon fill="#fff8e4" points={points([x+.14,y+.924,z+.54],[x+.5,y+.924,z+.54],[x+.5,y+.924,z+.28],[x+.14,y+.924,z+.28])}/>
  </g>;
}
const stops:Point[] = [[1.5,6,.65],[4.3,6,.65],[5.38,2.82,1.67],[8.5,6,.65]];
export default function WarehouseWorkflow({stage}:{stage:number}) {
  const [px,py] = project(stops[stage]);
  const [ox,oy] = project([0,0,0]);
  return <svg viewBox="75 44 550 340" role="img" aria-label={'Isometric warehouse model. Highlighted carton at '+['receiving','barcode scan','shelf storage','dispatch'][stage]} width="100%" height="100%">
    <defs><pattern id="floorGrid" width="52" height="24" patternUnits="userSpaceOnUse"><path d="M0 12L26 0l26 12-26 12z" fill="none" stroke="#b3bdb4" strokeWidth=".55"/></pattern></defs>
    <ellipse cx="345" cy="268" rx="219" ry="61" fill="#364a39" opacity=".09"/>
    <Block x={0} y={0} z={-.35} w={10.8} d={8} h={.35} colors={["#e7eade","#c5cdbb","#aab7a5"]}/>
    <polygon points={points([0,0,0],[10.8,0,0],[10.8,8,0],[0,8,0])} fill="url(#floorGrid)"/>
    {[0,1].map(row=><g key={row}>
      {[0,1,2,3].map(i=><Block key={i} x={1+i*2.1} y={.5+row*2.1} w={.12} d={.12} h={3.24} colors={steel}/>)}
      {[.32,1.55,2.79].map((z,level)=><Fragment key={z}>
        <Block x={.95} y={.5+row*2.1} z={z} w={6.55} d={1.35} h={.12} colors={rail}/>
        {[0,1,2].map(i=>(level!==2 || i!==1) && !(row===1 && level===1 && i===2) && <Carton key={i} x={1.18+i*2.1} y={.72+row*2.1} z={z+.13}/>)}
      </Fragment>)}
      {[0,1,2,3].map(i=><Block key={i} x={1+i*2.1} y={1.78+row*2.1} w={.1} d={.1} h={3.24} colors={steel}/>)}
    </g>)}
    {[1,4,7,9].map(x=><Block key={x} x={x} y={6.5} w={.15} d={.3} h={.5} colors={steel}/>)}
    <Block x={.8} y={5.85} z={.43} w={9.3} d={1.4} h={.18} colors={steel}/>
    {Array.from({length:33},(_,i)=><Block key={i} x={.9+i*.275} y={5.94} z={.61} w={.14} d={1.19} h={.04} colors={rail}/>)}
    <Block x={4.25} y={5.76} z={.6} w={.23} d={.2} h={1.65} colors={orange}/>
    <Block x={4.25} y={5.76} z={2.25} w={.25} d={1.64} h={.14} colors={orange}/>
    <g style={{transform:`translate(${px-ox}px,${py-oy}px)`,transition:"transform var(--travel, 1100ms) cubic-bezier(.45,0,.22,1)"}}><Carton x={0} y={0} z={0} active/></g>
    <Block x={4.25} y={7.23} z={.6} w={.23} d={.18} h={1.65} colors={orange}/>
    {stage===1 && <polygon points={points([4.42,5.94,2.2],[4.42,7.21,2.2],[4.42,7.21,.65],[4.42,5.94,.65])} fill="#ff6c32" opacity=".35"/>}
  </svg>;
}
