import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Factory } from "../src/factory.ts";
import type { CommandRunner, RunResult } from "../src/process/runner.ts";
import { TEST_CONFIG } from "./helpers/fakeLlm.ts";

const ok = (stdout: string): RunResult => ({ exitCode: 0, stdout, stderr: "", stdoutBuffer: Buffer.from(stdout), timedOut: false });

test("diagnostic : l'outil de compilation manquant est signalé avec la marche à suivre", { skip: process.platform !== "linux" }, async () => {
  const runner: CommandRunner = {
    async run(command) {
      if (command === "cmake") throw new Error("spawn cmake ENOENT");
      return ok(command === "sbx" ? '{"checks":[]}' : "1.0.0");
    },
  };
  const config = { ...TEST_CONFIG, projectsDir: mkdtempSync(join(tmpdir(), "doctor-")) };
  const checks = await new Factory(config, runner, { env: { TEST_KEY: "k" } }).doctor();
  const byId = new Map(checks.map((c) => [c.id, c]));
  assert.equal(byId.get("compilation:clang++")?.ok, true);
  assert.equal(byId.get("compilation:cmake")?.ok, false);
  assert.match(byId.get("compilation:cmake")?.message ?? "", /flutter doctor/);
});

test("diagnostic : un contrôle réseau « skip » de sbx ne produit pas d'avertissement", async () => {
  const diagnose = { checks: [{ id: "global-network-policy", status: "skip", message: "Skipped: Daemon failed" }] };
  const runner: CommandRunner = { async run(command, args) { return ok(command === "sbx" && args[0] === "diagnose" ? JSON.stringify(diagnose) : "1.0.0"); } };
  const config = { ...TEST_CONFIG, projectsDir: mkdtempSync(join(tmpdir(), "doctor-")) };
  const checks = await new Factory(config, runner, { env: { TEST_KEY: "k" } }).doctor();
  assert.equal(checks.some((c) => c.id === "sbx:reseau-agent"), false);
});
