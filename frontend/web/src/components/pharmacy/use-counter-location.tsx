"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";

export function useCounterLocation() {
  const [selected, setSelected] = useState("");
  const { data, isError } = useQuery<{ locations: { _id: string; name: string; code: string }[]; required: boolean }>({
    queryKey: ["pharmacy-counter-locations"],
    queryFn: () => apiFetch("/pharmacy/shifts/locations"),
  });
  const locations = data?.locations || [];
  const warehouseId = locations.length === 1 ? locations[0]._id : selected;
  const ready = Boolean(data && (!data.required || locations.some(location => location._id === warehouseId)));
  const field = data?.required ? (
    <label className="block">Counter location
      <select className="block w-full bg-slate-900 p-2" value={warehouseId} onChange={event => setSelected(event.target.value)}>
        <option value="">{locations.length ? "Select a location" : "No active assigned location"}</option>
        {locations.map(location => <option key={location._id} value={location._id}>{location.name} · {location.code}</option>)}
      </select>
    </label>
  ) : isError ? <span role="alert">Unable to load counter locations.</span> : null;
  return { warehouseId, ready, field };
}
