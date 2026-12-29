"use client";

import { useCallback, useState } from "react";
import type { HostelId } from "./types";
import { closestHostel, hostelAt, isOnCampus } from "./geo";
import { isDemoActive } from "./demo";

export type LocState = "idle" | "asking" | "ok" | "outside" | "denied" | "unavailable";

export interface HostelLocation {
  state: LocState;
  /** The hostel the device is currently inside, if any. */
  zone: HostelId | null;
  /** True when the device is within the 500 m campus geofence. */
  onCampus: boolean;
  /** GPS accuracy in metres. */
  accuracy: number | null;
  /** Closest hostel, set only while the device is outside every geofence. */
  nearest: { hostel: HostelId; meters: number } | null;
  locate: (done?: (zone: HostelId | null, state: LocState, onCampus: boolean) => void) => void;
}

export function useHostelLocation(): HostelLocation {
  const [state, setState] = useState<LocState>("idle");
  const [zone, setZone] = useState<HostelId | null>(null);
  const [onCampus, setOnCampus] = useState(false);
  const [accuracy, setAccuracy] = useState<number | null>(null);
  const [nearest, setNearest] = useState<HostelLocation["nearest"]>(null);

  const locate = useCallback<HostelLocation["locate"]>((done) => {
    if (isDemoActive()) {
      setState("ok");
      setZone("KCA1");
      setOnCampus(false);
      setAccuracy(10);
      setNearest(null);
      done?.("KCA1", "ok", false);
      return;
    }
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      setState("unavailable");
      setOnCampus(false);
      done?.(null, "unavailable", false);
      return;
    }
    setState("asking");

    const onOk = (pos: GeolocationPosition) => {
      const { latitude, longitude, accuracy: acc } = pos.coords;
      const inside = hostelAt(latitude, longitude);
      const campus = isOnCampus(latitude, longitude);
      const next: LocState = inside || campus ? "ok" : "outside";
      setState(next);
      setZone(inside?.name ?? null);
      setOnCampus(campus);
      setAccuracy(acc);
      if (inside || campus) {
        setNearest(null);
      } else {
        const info = closestHostel(latitude, longitude);
        setNearest(info ? { hostel: info.hostel.name, meters: info.meters } : null);
      }
      done?.(inside?.name ?? null, next, campus);
    };

    const onErr = (err: GeolocationPositionError) => {
      const next: LocState = err.code === 1 ? "denied" : "unavailable";
      setState(next);
      setZone(null);
      setOnCampus(false);
      done?.(null, next, false);
    };

    navigator.geolocation.getCurrentPosition(
      onOk,
      (err) => {
        // Permission denied is final; for anything else retry with coarse accuracy.
        if (err.code === 1) {
          onErr(err);
          return;
        }
        navigator.geolocation.getCurrentPosition(onOk, onErr, {
          enableHighAccuracy: false,
          timeout: 15000,
          maximumAge: 0,
        });
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 }
    );
  }, []);

  return { state, zone, onCampus, accuracy, nearest, locate };
}
