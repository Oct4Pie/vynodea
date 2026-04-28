import assert from "node:assert/strict";
import test from "node:test";
import { buildDevContainerHardeningArgs, describeContainerHardening } from "../apps/server/dist/runtime/providers/docker/hardening.js";

test("strict container hardening enables read-only rootfs and tmpfs mounts", () => {
  const args = buildDevContainerHardeningArgs({ strictContainers: true });
  assert.ok(args.includes("--read-only"));
  assert.ok(args.includes("/tmp:rw,nosuid,nodev,noexec,size=64m"));
  assert.ok(args.includes("/home/devruntime:rw,nosuid,nodev,size=64m"));

  const description = describeContainerHardening({ strictContainers: true });
  assert.equal(description.readOnlyRootfs, true);
  assert.deepEqual(description.tmpfs, ["/tmp", "/home/devruntime"]);
});

test("relaxed container hardening keeps baseline non-root and no-new-privileges defaults", () => {
  const args = buildDevContainerHardeningArgs({ strictContainers: false });
  assert.ok(args.includes("--user"));
  assert.ok(args.includes("1000:1000"));
  assert.ok(args.includes("no-new-privileges:true"));
  assert.ok(!args.includes("--read-only"));

  const description = describeContainerHardening({ strictContainers: false });
  assert.equal(description.readOnlyRootfs, false);
  assert.deepEqual(description.tmpfs, []);
});
