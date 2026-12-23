import { useEffect, useState } from "preact/hooks";
import { createNanoFetchClient } from "@/sdk";

export function browserClient() {
  return createNanoFetchClient({ baseUrl: location.origin });
}

// Only public reads belong here. Schedule the next read after this one finishes.
export function usePublicData<T>(initial: T, load: (client: ReturnType<typeof browserClient>) => Promise<T>) {
  const [data, setData] = useState(initial);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const next = await load(browserClient());
        if (active) {
          setData(next);
          setFailed(false);
        }
      } catch {
        if (active) setFailed(true);
      }
      if (active) timer = setTimeout(refresh, 10_000);
    }
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [load]);
  return { data, failed };
}
