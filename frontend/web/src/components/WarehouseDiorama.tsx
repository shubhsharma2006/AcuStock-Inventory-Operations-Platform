"use client";

import { useEffect, useRef, useState } from "react";
import WarehouseWorkflow from "./WarehouseWorkflow";
import s from "../app/workflow.module.css";

export default function WarehouseDiorama({stage, progress, playing, reduced}: {
  stage: number; progress: React.RefObject<number>; playing: boolean; reduced: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const state = useRef({stage, playing, reduced});
  const [ready, setReady] = useState(false);
  useEffect(() => { state.current = {stage, playing, reduced}; }, [stage, playing, reduced]);
  useEffect(() => {
    let closed = false;
    let teardown = () => {};
    void import("three").then(T => {
      const el = host.current;
      if (!el || closed) return;
      const renderer = new T.WebGLRenderer({antialias:true, alpha:true, powerPreference:"low-power"});
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.7));
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = T.PCFSoftShadowMap;
      el.appendChild(renderer.domElement);
      const scene = new T.Scene();
      const camera = new T.OrthographicCamera(-10,10,7,-7,.1,100);
      const target = new T.Vector3();
      scene.add(new T.HemisphereLight(0xf1f5ff,0x8987a8,2.6));
      const sun = new T.DirectionalLight(0xffead5,3.2);
      sun.position.set(-8,16,9);
      sun.castShadow = true;
      Object.assign(sun.shadow.camera,{left:-13,right:13,top:13,bottom:-13,far:50});
      sun.shadow.mapSize.set(1024,1024);
      sun.shadow.normalBias=.035;
      scene.add(sun);
      const unit = new T.BoxGeometry();
      const cylinder = new T.CylinderGeometry(.5,.5,1,16);
      const batches = new Map<string,{geo:typeof unit | typeof cylinder; material:InstanceType<typeof T.MeshStandardMaterial>; transforms:InstanceType<typeof T.Matrix4>[]}>();
      const materials = new Map<string,InstanceType<typeof T.MeshStandardMaterial>>();
      function material(color:string) {
        let m = materials.get(color);
        if (!m) { m = new T.MeshStandardMaterial({color,roughness:.68}); materials.set(color,m); }
        return m;
      }
      const pose = new T.Object3D();
      function part(x:number,y:number,z:number,w:number,h:number,d:number,color:string,group?:InstanceType<typeof T.Group>,round=false,rotation=0) {
        const geo = round ? cylinder : unit;
        pose.position.set(x,y,z); pose.scale.set(w,h,d); pose.rotation.set(rotation,0,0); pose.updateMatrix();
        if (group) {
          const mesh = new T.Mesh(geo,material(color));
          mesh.applyMatrix4(pose.matrix); mesh.castShadow = mesh.receiveShadow = true; group.add(mesh);
        } else {
          const key = color + round;
          const batch = batches.get(key) ?? {geo,material:material(color),transforms:[]};
          batch.transforms.push(pose.matrix.clone()); batches.set(key,batch);
        }
      }
      const graphite="#263144", steel="#8c9fad", citrus="#ff8c35", chalk="#ece7d8", blue="#395bb7";
      function carton(x:number,y:number,z:number,group?:InstanceType<typeof T.Group>,tracked=false) {
        part(x,y+.34,z,.9,.68,.74,tracked?citrus:"#c8a17c",group);
        part(x,y+.686,z,.15,.015,.745,"#f4dab2",group);
        part(x+.17,y+.39,z+.373,.35,.22,.012,chalk,group);
        for(let i=0;i<5;i++) part(x+.06+i*.045,y+.39,z+.382,i%2?.018:.03,.13,.008,graphite,group);
      }
      // Raised loading apron and inset safety markings.
      part(0,-.33,0,14.5,.65,9.4,graphite);
      part(0,.015,0,14.42,.08,9.32,"#b3bfcb");
      for(let i=0;i<22;i++) part(-6.7+i*.63,.065,3.86,.36,.02,.07,chalk);
      for(let i=0;i<5;i++) part(4.55+i*.4,.07,1.8,.14,.025,2.15,"#f2c670");
      // Two bays of industrial pallet racking.
      for(const z of [-3.15,-1.18]) {
        for(let i=0;i<5;i++) for(const side of [-.56,.56]) part(-5+i*2,1.87,z+side,.12,3.68,.12,blue);
        for(const y of [.3,1.55,2.8]) {
          part(-1,y,z,8.24,.12,1.24,steel);
          for(const side of [-.6,.6]) part(-1,y,z+side,8.25,.2,.1,citrus);
          for(let i=0;i<8;i++) if ((i+Math.round(y*4))%6!==0 && !(z===-1.18 && y===1.55 && i===6)) carton(-4.5+i,y+.11,z);
        }
      }
      // Roller conveyor and optical scan portal.
      for(const z of [1.7,2.68]) part(-.8,.81,z,9,.18,.12,graphite);
      for(let i=0;i<36;i++) part(-5.1+i*.25,.83,2.19,.16,1,.16,steel,undefined,true,Math.PI/2);
      for(const x of [-4.8,-1,3.2]) for(const z of [1.8,2.6]) part(x,.4,z,.14,.8,.14,graphite);
      for(const z of [1.52,2.85]) part(-1.3,1.32,z,.29,2.56,.22,blue);
      part(-1.3,2.57,2.18,.34,.24,1.55,blue);
      part(-1.3,2.42,2.18,.16,.05,1.24,"#64ffee");
      // Box truck with ribbed cargo body, cab glazing, hubs and tail lamps.
      const truck=new T.Group(); truck.position.set(5,0,-1.95); scene.add(truck);
      part(0,.66,0,2,.3,3.7,graphite,truck);
      part(0,1.64,-.59,2.03,1.73,2.62,chalk,truck);
      for(let i=0;i<10;i++) part(1.028,1.62,-1.76+i*.25,.032,1.53,.04,steel,truck);
      part(0,1.18,1.4,1.94,1.16,1.2,blue,truck);
      part(0,1.76,1.51,1.68,.5,.82,"#334657",truck);
      part(0,2.05,1.48,1.91,.12,1.12,blue,truck);
      for(const x of [-.73,.73]) part(x,1.1,2.015,.29,.16,.04,"#ffe6a0",truck);
      for(const x of [-1,1]) for(const z of [-1.19,1.28]) {
        const wheel=new T.Group(); wheel.position.set(x,.48,z); wheel.rotation.z=Math.PI/2; truck.add(wheel);
        part(0,0,0,.78,.28,.78,graphite,wheel,true);
        part(0,-x*.15,0,.39,.04,.39,steel,wheel,true);
      }
      const lift=new T.Group(); scene.add(lift);
      part(0,.36,0,.98,.56,1.26,citrus,lift);
      part(0,.92,-.12,.67,.52,.56,graphite,lift);
      for(const x of [-.42,.42]) {
        part(x,1.08,-.4,.065,1.42,.065,graphite,lift);
        part(x,1.1,.56,.09,2.1,.1,graphite,lift);
        for(const z of [-.41,.43]) part(x,.22,z,.22,.38,.38,graphite,lift);
      }
      part(0,1.81,-.08,1.03,.1,.99,blue,lift);
      const parcel=new T.Group(); carton(0,0,0,parcel,true); scene.add(parcel);
      const forks=new T.Group(); lift.add(forks);
      for(const x of [-.28,.28]) part(x,0,.95,.1,.09,.86,steel,forks);
      const beam=new T.Mesh(new T.BoxGeometry(.025,1.48,1.15),new T.MeshBasicMaterial({color:0x57fff0,transparent:true,opacity:.32,depthWrite:false}));
      beam.position.set(-1.3,1.66,2.19); scene.add(beam);
      for(const {geo,material:mat,transforms} of batches.values()) {
        const mesh=new T.InstancedMesh(geo,mat,transforms.length);
        transforms.forEach((matrix,i)=>mesh.setMatrixAt(i,matrix)); mesh.castShadow=mesh.receiveShadow=true; scene.add(mesh);
      }
      function resize(){const {width,height}=el!.getBoundingClientRect(); if(!width||!height)return;
        renderer.setSize(width,height,false); const half=Math.max(5.65,9.6*height/width);
        camera.top=half;camera.bottom=-half;camera.left=-half*width/height;camera.right=-camera.left;camera.updateProjectionMatrix();}
      const observer=new ResizeObserver(resize);observer.observe(el);resize();
      const angles=[.62,.47,.73,.85]; let angle=angles[0]; let last=0;
      renderer.setAnimationLoop(time=>{
        const {stage,playing,reduced}=state.current;
        const dt=Math.min((time-last)/1000,.1);last=time;
        const p=progress.current;
        const t=reduced?1:Math.min(1,p/.8);const u=t*t*(3-2*t);
        angle+= (angles[stage]-angle)*(reduced?1:1-Math.exp(-dt*2));
        camera.position.set(22*Math.sin(angle),15,22*Math.cos(angle));camera.lookAt(target.set(0,1.15,0));
        truck.position.z=-1.95+(stage===3?Math.max(0,(u-.72)/.28)*1.9:0);
        lift.position.set(stage===2?1.5:-4.9,0,stage===2?1.2-u*3.32:1.15);
        const locations=[[-5.75+1.5*u,.95,2.19],[-4.25+4.1*u,.95,2.19],[1.5,.95+.73*u,2.19-3.32*u],[1.5+3.5*Math.min(1,u/.72),1.68, -1.13+truck.position.z+1.95]];
        parcel.position.set(...locations[stage] as [number,number,number]);
        forks.position.y=stage===2?parcel.position.y-.05:.89;
        beam.visible=stage===1;beam.position.x=-1.3+(playing&&!reduced?.18*Math.sin(p*18):0);
        renderer.render(scene,camera);
      });
      setReady(true);
      teardown=()=>{observer.disconnect();renderer.setAnimationLoop(null);unit.dispose();cylinder.dispose();beam.geometry.dispose();beam.material.dispose();materials.forEach(m=>m.dispose());scene.traverse(o=>{if(o instanceof T.InstancedMesh)o.dispose();});sun.shadow.dispose();renderer.dispose();renderer.domElement.remove();};
    }).catch(()=>{if(!closed)setReady(false);});
    return ()=>{closed=true;teardown();};
  },[progress]);
  return <div className={s.model} role="img" aria-label={'Warehouse walkthrough: '+['unloading cartons','scanning a barcode','lifting stock to its bin','loading the outbound truck'][stage]}>
    {!ready && <WarehouseWorkflow stage={stage}/>}<div className={s.canvas} ref={host}/>
  </div>;
}
