// SPDX-License-Identifier: Apache-2.0
import { Command } from "@/components/shared/Copy";
import { FocusedPage } from "@/components/shared/Page";

export function SignIn() {
  return (
    <FocusedPage title="Sign in required" description="This dashboard only opens from the Vynodea CLI on this computer.">
      <div className="flex flex-col gap-3 rounded-xl border bg-card p-5 text-sm">
        <p>Run this in a terminal to get a new sign-in link:</p>
        <Command command="vynodea dashboard --open" />
        <p className="text-muted-foreground">Each link works once and expires after 10 minutes.</p>
      </div>
    </FocusedPage>
  );
}
