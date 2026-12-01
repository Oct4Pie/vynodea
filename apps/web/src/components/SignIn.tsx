// SPDX-License-Identifier: Apache-2.0
import { Lock } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export function SignIn() {
  return (
    <div className="mx-auto max-w-md px-4 py-16">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Lock className="h-5 w-5" />Sign in required</CardTitle>
          <CardDescription>The dashboard only accepts sessions opened from the CLI on this machine.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          <p>Run this in a terminal to open a fresh sign-in link:</p>
          <pre className="rounded-md bg-muted px-3 py-2 text-xs">vynodea dashboard --open</pre>
        </CardContent>
      </Card>
    </div>
  );
}
