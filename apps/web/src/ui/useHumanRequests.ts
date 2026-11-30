import { useCallback, useEffect, useState } from "react";
import type { HumanRequest } from "@cloudx/shared";
import { getHumanRequests } from "../humanRequestsApi.js";

const REQUESTS_CHANGED = "cloudx-requests-changed";

export function humanRequestsChanged() { window.dispatchEvent(new Event(REQUESTS_CHANGED)); }

export function requestNeedsAttention(request: HumanRequest): boolean {
  return request.status === "waiting" || request.status === "answered" && request.delivery.state !== "delivered";
}

export function useHumanRequests() {
  const [requests, setRequests] = useState<HumanRequest[]>([]);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  useEffect(() => {
    window.addEventListener(REQUESTS_CHANGED, refresh);
    window.addEventListener("online", refresh);
    return () => { window.removeEventListener(REQUESTS_CHANGED, refresh); window.removeEventListener("online", refresh); };
  }, [refresh]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const next = await getHumanRequests(controller.signal);
        if (controller.signal.aborted) return;
        setRequests(next);
        setError(undefined);
      } catch (error) {
        if (!controller.signal.aborted) setError(error instanceof Error ? error.message : String(error));
      } finally {
        if (!controller.signal.aborted) { setLoading(false); timer = setTimeout(() => void load(), 5000); }
      }
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [revision]);
  return { requests, error, loading, refresh };
}
