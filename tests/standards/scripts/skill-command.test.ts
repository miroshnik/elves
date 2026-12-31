import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it, setDefaultTimeout } from "bun:test";

import { invariant } from "../../../skills/spec/scripts/harness.ts";
import { clis } from "../../lib/cli.ts";
import { SPAWN_TIMEOUT } from "../../lib/spawn.ts";

setDefaultTimeout(SPAWN_TIMEOUT);

const SKILLS_DIR = fileURLToPath(new URL("../../../skills/", import.meta.url));

/** Скиллы — наборы команд: каждую зовут по её имени через `elves <команда>`, а не по имени скилла. */
const MANY: readonly string[] = ["spec"];

/** Скилл и имена его исполняемых скриптов (со строкой `#!`). */
interface Skill {
  name: string;
  commands: string[];
}

const SKILLS: Skill[] = readdirSync(SKILLS_DIR)
  .sort()
  .map((name) => ({
    name,
    commands: clis()
      .filter((c) => c.file.startsWith(`skills/${name}/scripts/`))
      .map((c) => c.name),
  }))
  .filter((s) => s.commands.length);

describe("Команда скилла называется так же, как скилл", () => {
  invariant(it, {
    registry: "скиллы с исполняемым скриптом",
    items: SKILLS,
    key: (s) => s.name,
    name: (s) =>
      MANY.includes(s.name)
        ? `\`${s.name}\` — набор команд, каждая под своим именем`
        : `команда скилла \`${s.name}\` — \`${s.name}\``,
    check: (s) => {
      if (MANY.includes(s.name)) {
        if (s.commands.length < 2)
          throw new Error(
            `skills/${s.name}: в MANY, а команда одна — ${s.commands.join()}: убери строку`,
          );
        return;
      }
      if (s.commands.join() !== s.name)
        throw new Error(
          `skills/${s.name}: команды ${s.commands.join(", ")} — скилл зовут одной командой «${s.name}», набор команд — строка в MANY`,
        );
    },
    violator: [
      {
        name: "скилл `ci-wait` с командой `wait-ci`",
        item: { name: "ci-wait", commands: ["wait-ci"] },
      },
      {
        name: "вторая команда рядом с командой скилла",
        item: { name: "slot", commands: ["leftovers", "slot"] },
      },
    ],
    includes: ["actuals", "ci-wait", "github"],
  });
});
