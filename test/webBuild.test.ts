import assert from "node:assert/strict";
import { test } from "node:test";
import { Factory } from "../src/factory.ts";
import { type CommandRunner, NodeCommandRunner } from "../src/process/runner.ts";
import { TEST_CONFIG } from "./helpers/fakeLlm.ts";
import { makeTempDir } from "./helpers/tmp.ts";

test("version web : une file par projet, signalée tant qu'elle n'est pas finie", async () => {
  const real = new NodeCommandRunner();
  let running = 0;
  let most = 0;
  // Flutter est simulé par un échec lent ; git reste le vrai binaire.
  const runner: CommandRunner = {
    run: async (command, args, options) => {
      if (command !== "flutter") return real.run(command, args, options);
      most = Math.max(most, ++running);
      await new Promise((done) => setTimeout(done, 20));
      running--;
      return { exitCode: 1, stdout: "", stderr: "", stdoutBuffer: Buffer.alloc(0), timedOut: false };
    },
  };
  const factory = new Factory({ ...TEST_CONFIG, projectsDir: makeTempDir("web-") }, runner, { env: { TEST_KEY: "k" } });
  const project = await factory.createProject("Web");
  const slug = project.readMeta().slug;
  await real.run("git", ["init", "--quiet", project.sourceDir]);
  await real.run("git", ["-C", project.sourceDir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "--allow-empty", "-m", "jeu"]);
  const commit = await project.sourceGit.head();
  project.updateMeta((m) => ({ ...m, builds: [{ iteration: 1, platform: "linux", path: "jeu", commit, createdAt: new Date().toISOString() }] }));

  const both = [factory.prepareWeb(slug), factory.prepareWeb(slug)];
  assert.equal(factory.isPreparingWeb(slug), true);
  assert.equal(factory.isPreparingWeb(), true);
  await factory.webSettled(slug);
  assert.deepEqual((await Promise.all(both)).map((r) => r.ok), [false, false]);
  assert.equal(most, 1, "les deux constructions ne se chevauchent pas");
  assert.equal(factory.isPreparingWeb(), false);
  assert.equal(factory.webVersion(slug), undefined);
});
