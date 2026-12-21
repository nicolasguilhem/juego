import assert from "node:assert/strict";
import { test } from "node:test";
import { RecordingRunner, type ProcessRecord } from "../src/process/recordingRunner.ts";
import type { CommandRunner, RunResult } from "../src/process/runner.ts";

function result(exitCode: number, stderr = ""): RunResult {
  return { exitCode, stdout: "", stderr, stdoutBuffer: Buffer.alloc(0), timedOut: false };
}

test("RecordingRunner consigne les processus sans jamais enregistrer l'entrée standard", async () => {
  const inner: CommandRunner = { run: async (_c, args) => (args[0] === "boom" ? result(1, `${"a".repeat(5000)}FIN`) : result(0)) };
  const runner = new RecordingRunner(inner);
  const records: ProcessRecord[] = [];
  await runner.run("sbx", ["secret", "set-custom"], { stdin: "cle-secrete" });
  runner.setSink((r) => records.push(r));
  await runner.run("sbx", ["secret", "set-custom", "--value-stdin"], { stdin: "cle-secrete" });
  await runner.run("sbx", ["boom", "x".repeat(1000)]);
  runner.setSink(null);
  await runner.run("sbx", ["ignoré"]);

  assert.equal(records.length, 2, "rien n'est consigné hors de la période active");
  assert.equal(records[0]?.exitCode, 0);
  assert.equal(records[0]?.stderrTail, undefined, "pas de sortie conservée en cas de succès");
  assert.ok(!JSON.stringify(records).includes("cle-secrete"));
  assert.ok((records[1]?.args[1]?.length ?? 0) < 400, "arguments tronqués");
  assert.match(records[1]?.stderrTail ?? "", /FIN$/);
});

test("RecordingRunner consigne aussi un processus qui ne démarre pas", async () => {
  const runner = new RecordingRunner({ run: async () => { throw new Error("ENOENT"); } });
  const records: ProcessRecord[] = [];
  runner.setSink((r) => records.push(r));
  await assert.rejects(runner.run("absent", []), /ENOENT/);
  assert.equal(records[0]?.error, "ENOENT");
});
