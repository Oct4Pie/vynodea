// SPDX-License-Identifier: Apache-2.0
import { useEffect, useState } from "react";
import { api, apiJson } from "@/lib/api";
import type { GeneralConfig } from "@/lib/api";

export function useDiffDisplay(): GeneralConfig["diffDisplay"] {
  const [display, setDisplay] = useState<GeneralConfig["diffDisplay"]>("unified");

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const general = await apiJson(api.api.config.general.$get());
        if (!cancelled) setDisplay(general.diffDisplay);
      } catch { /* keep unified */ }
    })();
    return () => { cancelled = true; };
  }, []);

  return display;
}
