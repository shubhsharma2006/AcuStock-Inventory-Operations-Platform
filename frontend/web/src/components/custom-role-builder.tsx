"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { useMyModules } from "@/hooks/use-module-permission";

type Staff = { _id: string; name?: string; email?: string; role: string };
type Role = { _id?: string; name: string; actions: string[]; members: string[]; __v?: number };
type Matrix = { roles: Role[]; templates: Record<string,string[]>;
  catalog: {key:string; label:string; moduleId:string; minimum?:string; supervisor?:boolean}[] };
const blank:Role = { name:"",actions:[],members:[] };
const url = "/permissions/custom-roles";
const field = "rounded-lg border border-slate-600 bg-slate-950 p-2 text-sm text-white";

export function CustomRoleBuilder({ users }: { users:Staff[] }) {
  const {data:account} = useMyModules();
  const manager = account && ["ADMIN","SUPER_ADMIN"].includes(account.role) && account.modules.users === "FULL_ACCESS";
  const [open,setOpen] = useState(false);
  const [draft,setDraft] = useState<Role>(blank);
  const [busy,setBusy] = useState(false);
  const [status,setStatus] = useState("");
  const client = useQueryClient();
  const {data,error,refetch} = useQuery<Matrix>({queryKey:["custom-roles"],queryFn:()=>apiFetch(url),
    enabled:Boolean(open && manager),retry:false,gcTime:0});
  if (!manager) return null;
  function toggle(group:"actions"|"members", value:string) {
    const list=draft[group];
    setDraft({...draft,[group]:list.includes(value)?list.filter(x=>x!==value):[...list,value]});
    setStatus("");
  }
  async function save() {
    setBusy(true);
    try {
      const {role}=await apiFetch<{role:Role}>(url+(draft._id?"/"+draft._id:""),{
        method:draft._id?"PUT":"POST",body:JSON.stringify({...draft,version:draft.__v})});
      setDraft(role);
      await refetch();
      await client.invalidateQueries({queryKey:["my-modules-permissions"]});
      setStatus("Saved "+role.name+" for "+role.members.length+" team members.");
    } catch(e) {setStatus(e instanceof Error?e.message:"Save failed");}
    finally {setBusy(false);}
  }
  return <details className="rounded-xl border border-slate-700 bg-slate-900 p-5 text-slate-100" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer font-semibold">Custom staff roles</summary>
    {error && <p role="alert">{error.message}</p>}
    {data && <fieldset disabled={busy} className="mt-4 space-y-5">
      <p className="text-sm text-slate-300">Choose which actions staff can keep. Business plan, base role, branch and licence checks still apply. Removing a member restores their base permissions.</p>
      <div className="flex flex-wrap gap-3">
        <select aria-label="Existing role" className={field} value={draft._id||""} onChange={e=>{
          setDraft(data.roles.find(r=>r._id===e.target.value)||blank);setStatus("");
        }}><option value="">New role</option>{data.roles.map(r=><option key={r._id} value={r._id}>{r.name}</option>)}</select>
        <input aria-label="Role name" className={field} placeholder="Role name" maxLength={60}
          value={draft.name} onChange={e=>setDraft({...draft,name:e.target.value})}/>
        {draft._id && <button className={field} onClick={()=>{setDraft({...blank,name:draft.name+" copy",actions:draft.actions});setStatus("");}}>Clone without members</button>}
      </div>
      {!draft._id && <div className="flex flex-wrap gap-2">{Object.entries(data.templates).map(([name,actions])=>
        <button className={field} key={name} onClick={()=>{setDraft({...blank,name,actions});setStatus("");}}>{name}</button>)}</div>}
      <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-4">
        {["pos","inventory","pharmacy","crm"].map(domain=><div className="space-y-2" key={domain}>
          <h3 className="text-xs font-bold uppercase tracking-wider text-amber-300">{domain}</h3>
          {data.catalog.filter(a=>a.key.startsWith(domain+".")).map(a=><label key={a.key} className="flex items-start gap-2 text-sm">
            <input className="mt-1" type="checkbox" checked={draft.actions.includes(a.key)} onChange={()=>toggle("actions",a.key)}/>
            <span>{a.label}{a.minimum==="admin"?" (admin only)":a.supervisor||a.minimum==="manager"?" (manager+)":""}</span>
          </label>)}
        </div>)}
      </div>
      <h3 className="font-semibold">Assigned staff</h3>
      <div className="grid max-h-48 gap-2 overflow-auto sm:grid-cols-2 lg:grid-cols-3">
        {users.filter(u=>["MANAGER","USER"].includes(u.role)).map(u=>{
          const other=data.roles.find(r=>r._id!==draft._id && r.members.includes(u._id));
          return <label className="flex items-center gap-2 text-sm" key={u._id}>
            <input type="checkbox" disabled={!!other} checked={draft.members.includes(u._id)} onChange={()=>toggle("members",u._id)}/>
            {u.name||u.email} · {other?.name||u.role}</label>;
        })}
      </div>
      <div className="flex items-center gap-3">
        <button disabled={!draft.name.trim()} className="rounded-lg bg-amber-400 px-4 py-2 font-semibold text-slate-950 disabled:opacity-40" onClick={save}>{busy?"Saving…":"Save role"}</button>
        <button className={field} onClick={()=>{setDraft(blank);setStatus("");}}>Clear</button>
        <p role="status" className="text-sm">{status}</p>
      </div>
      <details className="border-t border-slate-700 pt-4">
        <summary className="cursor-pointer">Pharmacist credential review</summary>
        <form className="mt-4 flex flex-wrap items-end gap-3" onSubmit={async e=>{
          e.preventDefault();
          const form=e.currentTarget;
          const fields=new FormData(form);
          const revoke=(e.nativeEvent as SubmitEvent).submitter?.getAttribute("name")==="revoke";
          if(!fields.get("staff")) return setStatus("Select a staff member.");
          if(revoke && !window.confirm("Revoke this staff member’s verified pharmacist status?")) return;
          setBusy(true);
          try {
            await apiFetch(url+"/credentials/"+fields.get("staff"),{method:"PUT",body:JSON.stringify({
              revoke,registrationNumber:fields.get("registration"),validUntil:fields.get("expiry"),
            })});
            setStatus(revoke?"Pharmacist verification revoked.":"Pharmacist credentials recorded.");
            form.reset();
          } catch(e){setStatus(e instanceof Error?e.message:"Update failed");}
          finally{setBusy(false);}
        }}>
          <label>Staff member<select className={field+" block"} required name="staff">
            <option value="">Select staff</option>
            {users.filter(u=>["USER","MANAGER"].includes(u.role)).map(u=>
              <option key={u._id} value={u._id}>{u.name||u.email}</option>)}
          </select></label>
          <label>Registration number<input className={field+" block"} required name="registration" maxLength={80}/></label>
          <label>Valid until (UTC)<input type="date" required className={field+" block"} name="expiry"/></label>
          <label className="w-full text-sm"><input type="checkbox" required/> I independently verified the registration and expiry.</label>
          <button className={field} type="submit">Record verification</button>
          <button className={field} type="submit" formNoValidate name="revoke">Revoke verification</button>
        </form>
      </details>
    </fieldset>}
  </details>;
}
