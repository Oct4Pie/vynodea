import assert from "node:assert/strict";
import test from "node:test";
import { buildDevContainerHardeningArgs } from "../apps/server/dist/runtime/providers/docker/hardening.js";

test("strict container hardening enables read-only rootfs and tmpfs mounts", () => {
  const args = buildDevContainerHardeningArgs({ strict: true });
  assert.ok(args.includes("--read-only"));
  assert.ok(args.includes("/tmp:rw,nosuid,nodev,noexec,size=64m"));
  assert.ok(args.includes("/home/vynodea:rw,nosuid,nodev,size=64m"));
});

test("relaxed container hardening keeps non-root, no-new-privileges and dropped caps", () => {
  const args = buildDevContainerHardeningArgs({ strict: false });
  assert.ok(args.includes("--user"));
  assert.ok(args.includes("1000:1000"));
  assert.ok(args.includes("no-new-privileges:true"));
  assert.equal(args[args.indexOf("--cap-drop") + 1], "ALL");
  assert.ok(!args.includes("--read-only"));
  assert.ok(!args.includes("--privileged"));
});
