// SPDX-License-Identifier: Apache-2.0
import { useEffect, useState } from "react";
import { api, apiJson } from "@/lib/api";

// Forms ask for the approval password only when one is set.
export function usePasswordSet(): boolean {
  const [passwordSet, setPasswordSet] = useState(false);
  useEffect(() => {
    apiJson(api.api.onboarding.$get()).then((state) => setPasswordSet(state.passwordSet)).catch(() => undefined);
  }, []);
  return passwordSet;
}
