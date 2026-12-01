// SPDX-License-Identifier: Apache-2.0
import {
  APPROVAL_CATEGORIES,
  approvalCategoryLabels,
  approvalPolicyPresets,
  commandThresholdSchema,
  type ApprovalPolicy,
  type ApprovalPolicyPreset,
  type ApprovalPreference,
  type CommandThreshold
} from "@vynodea/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

const preferences: ApprovalPreference[] = ["ask", "allow", "block"];
const thresholdLabels: Record<CommandThreshold, string> = {
  medium: "Medium and above (installs, high-risk, blocked)",
  high: "High and above (rm -rf, git push, curl | sh, blocked)",
  blocked: "Only blocked patterns (docker, sudo, mount)"
};

export function presetFor(policy: ApprovalPolicy): ApprovalPolicyPreset | "custom" {
  const match = (Object.keys(approvalPolicyPresets) as ApprovalPolicyPreset[]).find((name) => JSON.stringify(approvalPolicyPresets[name]) === JSON.stringify(policy));
  return match ?? "custom";
}

export function ApprovalPolicyForm({ value, onChange, disabled }: { value: ApprovalPolicy; onChange: (next: ApprovalPolicy) => void; disabled?: boolean }) {
  const preset = presetFor(value);
  return (
    <div className="space-y-5">
      <div className="space-y-2">
        <div className="text-sm font-medium">Preset</div>
        <div className="flex flex-wrap gap-2">
          {(Object.keys(approvalPolicyPresets) as ApprovalPolicyPreset[]).map((name) => (
            <Button key={name} type="button" size="sm" variant={preset === name ? "default" : "outline"} disabled={disabled} onClick={() => onChange({ ...approvalPolicyPresets[name], categories: { ...approvalPolicyPresets[name].categories } })}>
              {name[0].toUpperCase() + name.slice(1)}
            </Button>
          ))}
          {preset === "custom" && <span className="self-center text-xs text-muted-foreground">Custom</span>}
        </div>
      </div>

      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={value.enabled} disabled={disabled} onChange={(e) => onChange({ ...value, enabled: e.target.checked })} />
        Require approval for the actions below
      </label>

      <div className="space-y-2">
        <label htmlFor="command-threshold" className="text-sm font-medium">Commands that need approval</label>
        <select id="command-threshold" value={value.commandThreshold} disabled={disabled || !value.enabled} onChange={(e) => onChange({ ...value, commandThreshold: commandThresholdSchema.parse(e.target.value) })} className="w-full rounded-md border bg-background px-3 py-1.5 text-sm">
          {commandThresholdSchema.options.map((option) => <option key={option} value={option}>{thresholdLabels[option]}</option>)}
        </select>
      </div>

      <div className="divide-y rounded-md border">
        {APPROVAL_CATEGORIES.map((category) => (
          <div key={category} className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <div className="text-sm font-medium">{approvalCategoryLabels[category].label}</div>
              <div className="text-xs text-muted-foreground">{approvalCategoryLabels[category].description}</div>
            </div>
            <div className="flex shrink-0 overflow-hidden rounded-md border" role="radiogroup" aria-label={approvalCategoryLabels[category].label}>
              {preferences.map((preference) => (
                <button
                  key={preference}
                  type="button"
                  role="radio"
                  aria-checked={value.categories[category] === preference}
                  disabled={disabled || !value.enabled}
                  onClick={() => onChange({ ...value, categories: { ...value.categories, [category]: preference } })}
                  className={cn("px-3 py-1 text-xs capitalize", value.categories[category] === preference ? "bg-primary text-primary-foreground" : "hover:bg-muted")}
                >
                  {preference}
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>

      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-1" checked={value.agentsMayRespond} disabled={disabled} onChange={(e) => onChange({ ...value, agentsMayRespond: e.target.checked })} />
        <span>
          Let agents answer approvals over MCP
          <span className="block text-xs text-muted-foreground">They still need the approval password. Leave off unless you pass the password to an agent on purpose.</span>
        </span>
      </label>

      <div className="flex items-center gap-2">
        <label htmlFor="expiry" className="text-sm font-medium">Approval lifetime</label>
        <Input id="expiry" type="number" min={1} max={1440} className="w-24" disabled={disabled} value={value.expiryMinutes} onChange={(e) => onChange({ ...value, expiryMinutes: Math.min(1440, Math.max(1, Number(e.target.value) || 1)) })} />
        <span className="text-sm text-muted-foreground">minutes</span>
      </div>
    </div>
  );
}
