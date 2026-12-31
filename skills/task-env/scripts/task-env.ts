#!/usr/bin/env bun
/**
 * task-env — a task's environment (the task-env skill): the task's stack is the Docker Compose project `<project>-<N>`;
 * the machine's proxy — one Traefik per machine — gives containers of task stacks the addresses
 * `http://<service>.<N>.<project>.localhost` by their labels, without ports on the host (tests/capabilities/task-env/stacks).
 *
 * `up` brings the task's stack up: the number from the branch `<type>/<N>-slug`, the Compose project `<project>-<N>`
 * (without a number — `<project>`), the project's compose files plus the task's override on Compose's stdin — the
 * proxy's labels and network for the HTTP services of `env.http` in `.agents/elves.json`; their addresses go to Compose's
 * interpolation in `TASK_ENV_<SERVICE>_URL` (the compose file gives the app its own address); it prints the addresses.
 * `e2e` brings `<project>-<N>-e2e` up anew with clean volumes and runs the command on the host with the e2e addresses
 * in `TASK_ENV_*` variables; `down` takes both stacks of a task down with their volumes and the images they built —
 * `task close` calls it; `prune` takes down the stacks of the project's closed tasks left on the machine — orphans, the
 * task's state by GitHub. A stack that didn't come up — each failed service with its state and the end of its log.
 *
 * `check` holds the project's compose file to the isolation rules: Compose keeps two stacks of one project apart by the
 * project name — containers, volumes and networks get its prefix — and four entries bypass the prefix and break
 * isolation silently: `container_name`, a fixed host port, a volume or a network with `name:` or `external`, an
 * absolute path to code in `volumes` and `build`. It reads not the YAML but `docker compose config --format json`:
 * Compose has already brought the forms of writing (short and long syntax, the override file, variables, `extends`) to
 * one. Without path resolution — otherwise Compose makes relative paths absolute itself; with all profiles — otherwise
 * heavy services in `profiles` aren't shown. `config` needs no Docker daemon, it works in the sandbox too. `check` of
 * the Elves installer calls it for a project with a compose file.
 *
 * The proxy is the Compose project of `proxy/compose.yaml` next to this directory: the Docker provider with
 * `exposedByDefault: false` (a container without labels isn't published), its own network, the `web` entry point on
 * port 80 of 127.0.0.1, `restart: unless-stopped` (it comes back with Docker). A container leaves the routes when it
 * stops: Traefik follows Docker events. A task stack joins the proxy network as `external` — the proxy creates it, so
 * it goes up before the stack.
 *
 * The name (Compose project and network) and the port come from ELVES_PROXY and ELVES_PROXY_PORT, by default
 * `elves-proxy` and 80: a test runs its own proxy next to the machine's one, a machine with port 80 busy takes
 * another. The defaults live only here: the script passes both to the compose file explicitly (`composeEnv`), the file
 * has none (`${…:?}`); `check -g` of the installer imports `proxyName`.
 *
 * The proxy is in its own network only. A task stack's service names the proxy's network by a label (`proxyLabels`).
 *
 * Docker runs outside the Claude Code sandbox (the sandbox denies its socket), and an `excludedCommands` entry for this
 * script doesn't take it out: a call refused in the sandbox names itself whole to run outside it (`hint`; SKILL.md,
 * «Docker and the sandbox»).
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Help — `--help` or `-h` before `--` (after it — the e2e command's arguments; tests/standards/scripts/cli-help): a command's
 * synopsis (the first paragraph), what it does and examples; `task-env --help` — the synopses of all. The dispatcher takes
 * only the commands from here: a command without help can't be called. A project's scripts and tests run it from the
 * project's package — `elves task-env …` (bin/elves.ts imports `main`, `HELP` and `OVERVIEW` and prints them under its
 * name, #620).
 */
export const HELP: Record<string, string> = {
  up: `task-env up [<N>] [--profile <p>]...

Starts the Docker Compose stack of a task and prints the addresses of its services.
The stack is the Compose project <project>-<N>, with the number from the branch <type>/<N>-slug. The main checkout has the
stack <project>. A linked worktree whose branch names no task needs <N> or ELVES_TASK=<N>.
The services in env.http of .agents/elves.json, such as {"web": 3000}, get addresses like http://web.42.shop.localhost
through the machine's proxy, which is started if it isn't running. Published ports are on 127.0.0.1. The compose file can
use the HTTP addresses as TASK_ENV_<SERVICE>_URL.

  --profile   A Compose profile to start too; the option may be repeated.

The start waits for its place in the machine queue and holds it until the containers are healthy. A new stack isn't started
if Docker's virtual machine has too little free memory for it (env.memoryMb of .agents/elves.json says how much it needs);
the output shows the numbers and the running stacks.
Exit codes: 0 — the stack is up, 1 — a service failed, with its state and log, 2 — not tried. If ELVES_TASK_ENV_FAILED names
a file, the reason of a failure is added to it.

Examples:
  task-env up
  task-env up 42
  task-env up --profile worker`,
  e2e: `task-env e2e [--profile <p>]... [-- <command>...]

Starts a separate stack for e2e tests with empty volumes and runs the command against it. The stack is <project>-<N>-e2e
with its own addresses, and without a command it is only started. The command gets the addresses in TASK_ENV_PROJECT,
TASK_ENV_<SERVICE>_URL and TASK_ENV_<SERVICE>_<PORT>. The start uses the machine queue and checks the memory as up does; the
command itself runs outside the queue. The stack stays until the next run or down.
Exit codes: the command's own; if the stack didn't start, 1 or 2 as in up.

Examples:
  task-env e2e -- bun run test:e2e
  task-env e2e --profile worker -- bun test e2e`,
  down: `task-env down [<N>]

Removes the stacks of a task, dev and e2e, with their volumes and the images they built. Without <N> it is the task of the
branch. Pulled images stay, and so does an image that another container uses.
A + line is a removed stack, a ○ line is nothing to remove, a ! line is a stack that wasn't removed. github task close runs
this command.
Exit codes: 0 — removed or nothing to remove, 2 — something wasn't removed, or Docker isn't available.

Examples:
  task-env down
  task-env down 42`,
  prune: `task-env prune

Removes the stacks that closed tasks of this project left on the machine, with their volumes and built images. GitHub says
which tasks are closed. It leaves the stacks of open tasks, of the main checkout and of another project with the same name.
Exit codes: 0 — done or nothing to remove, 2 — something wasn't removed or checked, or Docker isn't available.

Examples:
  task-env prune`,
  check: `task-env check [<dir>]

Checks that the compose file lets the stacks of several tasks run side by side. <dir> is the current directory by default.
The rules: no container_name, no fixed host port, no name or external on volumes and networks, and paths to the code
relative to the compose file. Each violation is a ❌ line.
A ! line is a warning: a service calls an env.http service by its short name, which another stack may answer. Use the name
that Compose gives the container there, \${COMPOSE_PROJECT_NAME}-<service>-1.
Exit codes: 0 — no violation (warnings don't count) or no compose file, 1 — violations, 2 — not checked: no docker compose,
or the file doesn't parse.

Examples:
  task-env check
  task-env check services/api`,
  "proxy up": `task-env proxy up

Starts the machine's proxy, which gives the services of all stacks their *.localhost addresses, and waits until it is
healthy. The proxy is Traefik in Docker, one for all projects. If it runs already, it is brought to the current version of
its compose file. ELVES_PROXY_PORT sets another port when 80 is taken.
Exit codes: 0 — the proxy is running, 2 — it didn't start, with the reason.

Examples:
  task-env proxy up`,
  "proxy down": `task-env proxy down

Stops the machine's proxy and removes it with its network. The stacks connected to it must be taken down first.
Exit codes: 0 — removed, 2 — not removed, with the reason.

Examples:
  task-env proxy down`,
};

/**
 * A command in the overview: its synopsis and the first sentence of its help. A copy of `overviewEntry` of
 * skills/github/scripts/command.ts: task-env imports no other skill (tests/standards/scripts/skill-imports), and
 * tests/standards/scripts/cli-help holds every overview to the same.
 */
function overviewEntry(help: string): string {
  const [synopsis, about = ""] = help.split("\n\n");
  const lead = /^[\s\S]*?\.(?=\s|$)/.exec(about)?.[0] ?? "";
  return `${synopsis}\n    ${lead.replace(/\n/g, " ")}`.replace(/^/gm, "  ");
}

/** `task-env --help`: what the script is and each command in a line. */
export const OVERVIEW = [
  "task-env — a task's environment on this machine: its own Docker Compose stack with *.localhost addresses",
  "",
  ...Object.values(HELP).map(overviewEntry),
  "",
  "task-env <command> --help — options, exit codes and examples",
].join("\n");

/** The command the arguments start with: `proxy up`, `down`; none — undefined. */
const commandOf = (argv: string[]) =>
  Object.keys(HELP).find((c) => `${argv.join(" ")} `.startsWith(`${c} `));

/** The help the arguments before `--` ask for (`--help`, `-h`): of their command, otherwise the overview; none — undefined. */
function helpOf(argv: string[]): string | undefined {
  const own = argv.includes("--") ? argv.slice(0, argv.indexOf("--")) : argv;
  if (!own.some((a) => a === "--help" || a === "-h")) return undefined;
  const cmd = commandOf(own);
  return cmd ? HELP[cmd] : OVERVIEW;
}

/** The proxy's compose file: the skill directory's `proxy/compose.yaml`. */
export const PROXY_FILE = fileURLToPath(
  new URL("../proxy/compose.yaml", import.meta.url),
);
/** The proxy's Compose service — the Traefik container. */
const SERVICE = "traefik";
/** The entry point routers of task stacks attach to: HTTP on the proxy's port. */
export const ENTRY_POINT = "web";

/** The proxy's default name: the installer and other scripts import it; the compose file has no default of its own. */
export const PROXY = "elves-proxy";

/** The proxy's name — its Compose project and network; `check -g` of the installer looks for it by this function. */
export const proxyName = (env: NodeJS.ProcessEnv = process.env) =>
  env.ELVES_PROXY || PROXY;

/** The proxy's port on 127.0.0.1. */
export const proxyPort = (env: NodeJS.ProcessEnv = process.env) =>
  env.ELVES_PROXY_PORT || "80";

/**
 * The environment of the proxy's compose file: the name and the port are passed explicitly — the file has no defaults
 * of its own (`${…:?}`), they live only here (#396, question 1).
 */
export const composeEnv = (
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv => ({
  ...env,
  ELVES_PROXY: proxyName(env),
  ELVES_PROXY_PORT: proxyPort(env),
});

/** A service's address through the machine's proxy: its port is in the address when it isn't 80. */
export const addressUrl = (host: string, port = proxyPort()) =>
  `http://${host}${port === "80" ? "" : `:${port}`}`;

// ----------------------------------------------------------------------------
// Addresses
// ----------------------------------------------------------------------------

/** A DNS label and a Compose project name at once: lowercase letters, digits and `-`. */
const dnsLabel = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/** `<project>` of stacks and addresses by the repository name (#393, question 6): `projectName` takes it from `origin`. */
export const hostProject = (repo: string) => dnsLabel(repo) || "project";

export interface ProxyRoute {
  /** The Compose project of the stack: `<project>-<N>`, `<project>-<N>-e2e`, `<project>` without a task. */
  stack: string;
  /** The Compose service. */
  service: string;
  /** The address host: `<service>.<N>.<project>.localhost`. */
  host: string;
  /** The service's HTTP port inside the container. */
  port: number;
  /** The proxy's network — the one the proxy reaches the container through. */
  network: string;
}

/**
 * Traefik labels for an HTTP service of a task stack: a router by host on the `web` entry point and a service to the
 * container's port. The router and the service are named `<stack>-<service>`: unique on the machine, and replicas of
 * one service (`--scale`) carry the same labels — Traefik balances between them. The network for reaching the
 * container — by a label (#545): without it Traefik takes the provider's default network, and when the container isn't
 * in that one — the first of its networks in Go's map order, a random one per configuration, and a stack in its
 * `default` and the proxy's network would answer or not by chance.
 */
export function proxyLabels(r: ProxyRoute): Record<string, string> {
  const id = `${r.stack}-${r.service}`;
  return {
    "traefik.enable": "true",
    "traefik.docker.network": r.network,
    [`traefik.http.routers.${id}.rule`]: `Host(\`${r.host}\`)`,
    [`traefik.http.routers.${id}.entrypoints`]: ENTRY_POINT,
    [`traefik.http.routers.${id}.service`]: id,
    [`traefik.http.services.${id}.loadbalancer.server.port`]: String(r.port),
  };
}

interface Result {
  code: number;
  out: string;
}

/** The first line of a failed docker's output, or the launch error. */
function why(r: ReturnType<typeof spawnSync>) {
  if (r.error)
    return (r.error as NodeJS.ErrnoException).code === "ENOENT"
      ? "docker not found — task-env needs Docker (Docker Desktop on macOS)"
      : r.error.message;
  const text = `${r.stderr ?? ""}`.trim() || `${r.stdout ?? ""}`.trim();
  const lines = text
    .split("\n")
    .filter((l) => /error|cannot|denied|failed|not permitted/i.test(l));
  return (
    lines.at(-1) ??
    text.split("\n").at(-1) ??
    `docker: code ${r.status}`
  ).trim();
}

/** An argument for the shell: as is without the shell's special characters, otherwise in single quotes. */
const quoted = (arg: string) =>
  /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;

/** This very call ready for the shell — the script's or the package's `elves task-env …`, whichever was run. */
const thisCall = () =>
  ["bun", "--no-env-file", ...process.argv.slice(1)].map(quoted).join(" ");

/** A hint for a docker failure: what to do about it. */
function hint(reason: string, env: NodeJS.ProcessEnv) {
  if (/already allocated|address already in use|bind/i.test(reason))
    return ` — port 127.0.0.1:${proxyPort(env)} is busy: free it or set ELVES_PROXY_PORT (the addresses then carry the port)`;
  if (
    /cannot connect to the docker daemon|is the docker daemon running/i.test(
      reason,
    )
  )
    return " — Docker isn't running: start it (Docker Desktop on macOS)";
  if (/docker\.sock|not permitted|permission denied/i.test(reason))
    return ` — an agent's sandbox? Docker doesn't work in it (SKILL.md, «Docker and the sandbox»): run the whole command outside it, a separate call with dangerouslyDisableSandbox: ${thisCall()}`;
  if (/address pools/i.test(reason))
    return " — Docker is out of network subnets: take down stacks nobody needs or widen default-address-pools (SKILL.md, «Network subnets»)";
  return "";
}

/** `docker compose` of the proxy. */
function compose(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync("docker", ["compose", "-f", PROXY_FILE, ...args], {
    encoding: "utf8",
    env: composeEnv(env),
  });
}

/** The proxy containers of a Compose project in any state — a `format` line each; Docker unavailable — the reason. */
function proxyContainers(
  project: string,
  format: string,
  env: NodeJS.ProcessEnv,
): string[] | string {
  const filters = [
    "--filter",
    `label=com.docker.compose.project=${project}`,
    "--filter",
    `label=com.docker.compose.service=${SERVICE}`,
  ];
  const r = spawnSync(
    "docker",
    ["ps", "--all", ...filters, "--format", format],
    { encoding: "utf8", env, timeout: 10_000 },
  );
  if (r.error || r.status !== 0) return why(r);
  return r.stdout.split("\n").filter(Boolean);
}

/** Whether the proxy container runs: true / false; Docker unavailable — the reason. */
export function proxyRunning(
  env: NodeJS.ProcessEnv = process.env,
): boolean | string {
  const states = proxyContainers(proxyName(env), "{{.State}}", env);
  return typeof states === "string" ? states : states.includes("running");
}

/**
 * `proxy up`: the proxy brought to the compose file and healthy (`--wait`), in its own network only. Whether it runs, the
 * installer's `check -g` says — a `proxy status` command of its own nothing called (#934).
 */
function up(env: NodeJS.ProcessEnv): Result {
  const name = proxyName(env);
  const r = compose(["up", "--detach", "--wait", "--quiet-pull"], env);
  if (r.error || r.status !== 0) {
    const reason = why(r);
    return {
      code: 2,
      out: `proxy ${name}: not started — ${reason}${hint(reason, env)}`,
    };
  }
  return {
    code: 0,
    out: `proxy ${name}: running — ${addressUrl("<service>.<N>.<project>.localhost", proxyPort(env))} on 127.0.0.1, routes by container labels (network ${name})`,
  };
}

function down(env: NodeJS.ProcessEnv): Result {
  const r = compose(["down"], env);
  if (r.error || r.status !== 0) {
    const reason = why(r);
    const attached = /active endpoints/i.test(reason)
      ? " — task stacks are still in its network: take them down first"
      : hint(reason, env);
    return {
      code: 2,
      out: `proxy ${proxyName(env)}: not removed — ${reason}${attached}`,
    };
  }
  return { code: 0, out: `proxy ${proxyName(env)}: removed` };
}

// ----------------------------------------------------------------------------
// check — the compose file isolation rules
// ----------------------------------------------------------------------------

/**
 * Compose files Docker Compose looks for, in its order. The installer imports the list — its `check` doesn't start this
 * script in a project without a compose file.
 */
export const COMPOSE_FILES = [
  "compose.yaml",
  "compose.yml",
  "docker-compose.yaml",
  "docker-compose.yml",
];

/**
 * Sources of a bind mount that are the machine's resources, not code — the Docker socket, `/etc/localtime`, devices:
 * they don't tie a stack to a checkout (#398, question 3).
 */
const MACHINE = /^\/(?:var\/run|run|etc|dev|proc|sys)(?:\/|$)/;
/** `docker compose config` reads a few files — longer than this is a hang, not work. */
const CONFIG_TIMEOUT = 20_000;
/** A mounted file bigger than this is data, not a config: `check` doesn't read it for addresses. */
const MOUNTED_LIMIT = 1024 * 1024;

interface Port {
  target: number;
  published?: string;
  host_ip?: string;
  protocol?: string;
}
interface Mount {
  type: string;
  source?: string;
}
interface Service {
  container_name?: string;
  ports?: Port[];
  volumes?: Mount[];
  build?: { context?: string; dockerfile?: string };
  networks?: Record<string, unknown>;
  environment?: Record<string, string | null>;
  command?: string[] | null;
  entrypoint?: string[] | null;
  configs?: { source: string }[];
}
interface Resource {
  name?: string;
  external?: boolean;
}
/** The part of the normalized `docker compose config --format json` the rules read. */
interface Config {
  name: string;
  services?: Record<string, Service>;
  volumes?: Record<string, Resource>;
  networks?: Record<string, Resource>;
  configs?: Record<string, { file?: string; content?: string }>;
}

const absolute = (p: string) =>
  p.startsWith("/") || p === "~" || p.startsWith("~/");
const list = (names: string[]) =>
  `${names.length === 1 ? "service" : "services"} ${names.join(", ")}`;

/** Violations of the isolation rules, one line each: services, then volumes, then networks; Compose sorts the keys. */
function violations(config: Config, file: string): string[] {
  const out: string[] = [];
  const line = (subject: string, what: string) =>
    out.push(`❌ ${file}: ${subject} — ${what}`);
  const services = Object.entries(config.services ?? {});
  for (const [name, s] of services) {
    const subject = `service ${name}`;
    if (s.container_name)
      line(
        subject,
        `container_name ${s.container_name}: a second task stack can't start; remove it, Compose names containers by the project`,
      );
    for (const p of s.ports ?? []) {
      if (!p.published) continue;
      const proto = p.protocol && p.protocol !== "tcp" ? `/${p.protocol}` : "";
      const host = p.host_ip ? `${p.host_ip}:` : "";
      line(
        subject,
        `fixed host port ${host}${p.published}:${p.target}${proto}: two task stacks contend for it; publish 127.0.0.1::${p.target}${proto} or drop ports`,
      );
    }
    // a URL context (a git repository) isn't absolute either: it starts neither with / nor with ~
    for (const [field, p] of [
      ["context", s.build?.context],
      ["dockerfile", s.build?.dockerfile],
    ] as const) {
      if (p && absolute(p))
        line(
          subject,
          `build ${field}: absolute path ${p}: builds code outside the task's worktree; use a path relative to the compose file`,
        );
    }
    for (const v of s.volumes ?? []) {
      if (
        v.type === "bind" &&
        v.source &&
        absolute(v.source) &&
        !MACHINE.test(v.source)
      ) {
        line(
          subject,
          `volumes: absolute path ${v.source}: mounts code outside the task's worktree; use a path relative to the compose file`,
        );
      }
    }
  }
  const shared = (
    kind: "volume" | "network",
    key: string,
    r: Resource,
    users: string[],
    why: string,
  ) => {
    const subject = `${kind} ${key} (${list(users)})`;
    if (r.external) line(subject, `external: ${why}; drop external`);
    else if (r.name && r.name !== `${config.name}_${key}`)
      line(
        subject,
        `name ${r.name}: ${why}; remove name, Compose prefixes it by the project`,
      );
  };
  for (const [key, r] of Object.entries(config.volumes ?? {})) {
    const users = services
      .filter(([, s]) =>
        (s.volumes ?? []).some((v) => v.type === "volume" && v.source === key),
      )
      .map(([n]) => n);
    shared(
      "volume",
      key,
      r,
      users,
      "task stacks share it, down -v of one wipes another's data",
    );
  }
  for (const [key, r] of Object.entries(config.networks ?? {})) {
    const users = services
      .filter(([, s]) => Object.hasOwn(s.networks ?? {}, key))
      .map(([n]) => n);
    shared(
      "network",
      key,
      r,
      users,
      "task stacks share it and reach each other's services",
    );
  }
  return out;
}

/**
 * An address that names `service` by its short name: the host of a URL or `host:port`. A longer name doesn't count —
 * `<stack>-web-1`, `web.42.shop.localhost`, `webapp`, and neither does the last segment of a path or an image
 * (`registry.test/web:3000`). In a URL only the host counts: a login or a password before `@` (`http://web:secret@db`),
 * a path and a query aren't a host (#926).
 */
function shortAddress(service: string): RegExp {
  const name = service.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `[a-z][a-z0-9+.-]*://(?:[^/\\s@]*@)?${name}(?![\\w.-]|(?::[^/\\s@]*)?@)|(?<![\\w./-])${name}:\\d{1,5}(?!\\d)`,
    "i",
  );
}

/** The text of a mounted file relative to the compose file; a directory (code), a missing or an oversized file — nothing. */
function mountedText(dir: string, source: string): string {
  try {
    const file = path.resolve(dir, source);
    const stat = statSync(file);
    return stat.isFile() && stat.size <= MOUNTED_LIMIT
      ? readFileSync(file, "utf8")
      : "";
  } catch {
    return "";
  }
}

/**
 * `!` lines (#806): a service of the stack addresses an `env.http` service by its short name. Docker looks a name up over
 * the container's networks in the order of their names, the proxy's network comes before `<stack>_<network>`, so a short
 * name that got into the proxy's network — it happened, how is not established — leads to another task's stack; the
 * container's name is one on the machine. A warning, not a violation: short names are the norm in compose files, and
 * normally the name stays the stack's. Environment (with `env_file`, Compose merged it), `command`, `entrypoint`, bind
 * mounted files and `configs`.
 */
function shortNames(
  config: Config,
  http: Record<string, number>,
  dir: string,
  file: string,
): string[] {
  const targets = Object.keys(http).filter((s) => config.services?.[s]);
  const out: string[] = [];
  for (const [name, s] of Object.entries(config.services ?? {})) {
    const places: [string, string][] = [
      ...Object.entries(s.environment ?? {}).map(([k, v]): [string, string] => [
        `environment ${k}`,
        v ?? "",
      ]),
      ["command", (s.command ?? []).join(" ")],
      ["entrypoint", (s.entrypoint ?? []).join(" ")],
    ];
    for (const v of s.volumes ?? []) {
      if (v.type === "bind" && v.source && !absolute(v.source))
        places.push([`mounted file ${v.source}`, mountedText(dir, v.source)]);
    }
    for (const c of s.configs ?? []) {
      const { file: source, content } = config.configs?.[c.source] ?? {};
      if (source)
        places.push([`mounted file ${source}`, mountedText(dir, source)]);
      if (content) places.push([`config ${c.source}`, content]);
    }
    for (const [where, text] of places) {
      for (const target of targets) {
        if (shortAddress(target).test(text)) {
          out.push(
            `! ${file}: service ${name} — ${where}: the short name ${target} of an env.http service may reach another task's stack; use the container name \${COMPOSE_PROJECT_NAME}-${target}-1`,
          );
        }
      }
    }
  }
  return out;
}

/** `check`: the exit code; all lines go to stdout — `check` of the installer reads them from there. */
function check(dir: string): number {
  const file = COMPOSE_FILES.find((f) => existsSync(path.join(dir, f)));
  if (!file)
    return (console.log(`no compose file in ${dir} — nothing to check`), 0);
  const notChecked = (why: string) => (
    console.log(`○ ${file}: not checked — ${why}`),
    2
  );
  const r = spawnSync(
    "docker",
    [
      "compose",
      "--profile",
      "*",
      "config",
      "--no-path-resolution",
      "--format",
      "json",
    ],
    { cwd: dir, encoding: "utf8", timeout: CONFIG_TIMEOUT },
  );
  const error = r.error as NodeJS.ErrnoException | undefined;
  if (error?.code === "ENOENT") return notChecked("docker not found");
  if (error) return notChecked(`docker compose config: ${error.message}`);
  if (r.status !== 0)
    return notChecked(
      `docker compose config: ${r.stderr.trim().split("\n")[0] || `exit code ${r.status}`}`,
    );
  let config: Config;
  try {
    config = JSON.parse(r.stdout) as Config;
  } catch {
    return notChecked("docker compose config printed no JSON");
  }
  const lines = violations(config, file);
  // the settings are the repository's, the compose file may be in a subdirectory of it
  const http = httpServices(git(dir, "rev-parse", "--show-toplevel") || dir);
  const notes =
    typeof http === "string"
      ? [`○ ${http} — short names of env.http services not checked`]
      : shortNames(config, http, dir, file);
  console.log(
    [
      ...lines,
      ...notes,
      ...(lines.length ? [] : [`${file}: the task isolation rules hold`]),
    ].join("\n"),
  );
  return lines.length ? 1 : 0;
}

// ----------------------------------------------------------------------------
// The task's stack — up, e2e, down
// ----------------------------------------------------------------------------

// canon task types — a copy of TASK_TYPES and BRANCH_CONV_RE from skills/actuals/scripts/actuals.ts (and in skills/github/scripts/github.ts):
// no shared module: task-env imports no other skill (tests/standards/scripts/skill-imports); the tests/standards/scripts/task-branch
// standard keeps the parsing identical
const TASK_TYPES = [
  "feat",
  "fix",
  "docs",
  "refactor",
  "perf",
  "test",
  "chore",
  "ci",
  "build",
  "research",
];
const TASK_BRANCH_RE = new RegExp(
  "^(?:[\\p{L}\\p{N}_.-]+/)?(" + TASK_TYPES.join("|") + ")/(\\d{1,6})-",
  "iu",
);

/** A task branch by the canon — `[<area>/]<type>/<N>-<slug>`: the type (lowercased) and the number, otherwise null. */
export function taskBranch(
  branch: string,
): { type: string; issue: number } | null {
  const m = TASK_BRANCH_RE.exec(branch);
  return m ? { type: m[1]!.toLowerCase(), issue: parseInt(m[2]!, 10) } : null;
}

/**
 * Override files Compose takes next to the compose file by itself, in its order (checked on Compose 5.6). With
 * explicit `-f` it takes none — the script passes the project's one along with the task's override.
 */
const OVERRIDE_FILES = [
  "compose.override.yml",
  "compose.override.yaml",
  "docker-compose.override.yml",
  "docker-compose.override.yaml",
];
/** `docker compose up` output with an image build can be long; the default buffer would cut the run. */
const MAX_BUFFER = 64 * 1024 * 1024;
/** How long `up --wait` waits for healthchecks: a service that isn't healthy by then failed. */
const WAIT_TIMEOUT = "300";
/** Log lines of a failed service the report shows. */
const LOG_TAIL = "20";
/**
 * The slot skill's script: installed skills sit side by side — on the machine and in the package. A neighbor's script
 * run as a process, not imported (tests/standards/scripts/skill-imports): without it the stack comes up outside the queue.
 */
const SLOT_SCRIPT = fileURLToPath(
  new URL("../../slot/scripts/slot.ts", import.meta.url),
);

/**
 * Bringing a stack up is heavy work of the machine — containers with databases and a broker start at once, on macOS in
 * one Docker VM — so it takes a place in the machine queue of the slot skill (tests/capabilities/task-env/stacks):
 * it waits while heavy runs hold all the machine's slots and prints whom it waits for, and gives the place back when
 * `up --wait` is over — the containers are healthy — not for the stack's whole life: the e2e command after it runs
 * outside the slot.
 *
 * The place is slot's `--for <PID>` of a holder — a shell that lives while this process does: `--for` holds the slot
 * until its process exits, and the holder is killed when the stack is up. The holder is a grandchild re-parented to
 * init, which reaps it at once: our own child would stay a zombie through a synchronous e2e command, and a zombie
 * counts as alive for the queue. No queue in CI and inside a slot — slot decides that itself.
 */
function inSlot<T>(what: string, fn: () => T): T {
  const outside = (why: string) => (
    console.log(`○ slot: ${why} — ${what} comes up outside the machine queue`),
    fn()
  );
  if (!existsSync(SLOT_SCRIPT))
    return outside("the slot skill isn't next to task-env");
  const holder = spawnSync(
    "sh",
    [
      "-c",
      `(while kill -0 ${process.pid} 2>/dev/null; do sleep 1; done) </dev/null >/dev/null 2>&1 & echo $!`,
    ],
    { encoding: "utf8" },
  );
  const pid = Number(holder.stdout?.trim());
  if (!pid)
    return outside(
      `no holder process — ${holder.error?.message ?? `sh: code ${holder.status}`}`,
    );
  try {
    // the ticket names the work by the script's text — slot's scriptCommand; the queue lines go to our stderr
    const r = spawnSync(
      process.execPath,
      ["--no-env-file", SLOT_SCRIPT, "--for", String(pid)],
      {
        stdio: ["ignore", "ignore", "inherit"],
        env: { ...process.env, npm_lifecycle_script: `task-env ${what}` },
      },
    );
    if (r.error || r.status !== 0)
      return outside(
        `no place in the queue — ${r.error?.message ?? `slot: code ${r.status}`}`,
      );
    return fn();
  } finally {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* the holder is gone already */
    }
  }
}

const git = (dir: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "";
};

/**
 * The checkout's branch: `branch --show-current`, in the middle of a rebase (HEAD is detached, the branch is empty) — the
 * branch being rebased from `rebase-merge/head-name` or `rebase-apply/head-name` of the worktree's git directory (#639).
 */
export function currentBranch(root: string): string {
  const now = git(root, "branch", "--show-current");
  if (now) return now;
  for (const dir of ["rebase-merge", "rebase-apply"]) {
    const file = git(
      root,
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      `${dir}/head-name`,
    );
    if (!file || !existsSync(file)) continue;
    const ref = readFileSync(file, "utf8").trim();
    if (ref.startsWith("refs/heads/")) return ref.slice("refs/heads/".length);
  }
  return "";
}

/** A linked worktree, not the main checkout: its git directory differs from the repository's common one. */
export function isLinkedWorktree(root: string): boolean {
  const dir = git(root, "rev-parse", "--path-format=absolute", "--git-dir");
  const common = git(
    root,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  );
  return !!dir && !!common && dir !== common;
}

/** A linked worktree without a task branch: the main checkout's stack isn't its — the refusal, otherwise null. */
function noTaskRefusal(root: string, command: string): string | null {
  if (!isLinkedWorktree(root) || taskBranch(currentBranch(root))) return null;
  return `task-env ${command}: the worktree ${root} has no task branch (HEAD is detached or the branch isn't <type>/<N>-slug), and the main checkout's stack isn't taken from a worktree; finish the rebase or switch to the task branch, or give the number: task-env ${command} <N>`;
}

/**
 * `<project>` of stacks and addresses: the repository of `origin` (the last part of its URL without `.git`), without a
 * remote — the main checkout's directory. Not the directory Compose takes by default: a worktree's is random
 * (`session-379-…`), and stacks of one project would get different names (#393, question 6).
 */
export function projectName(root: string): string {
  const url = git(root, "remote", "get-url", "origin").replace(/\/+$/, "");
  const common = git(
    root,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  );
  const name = url
    ? url
        .split(/[/:]/)
        .at(-1)!
        .replace(/\.git$/, "")
    : common
      ? path.basename(path.dirname(common))
      : path.basename(root);
  return hostProject(name);
}

export interface Stack {
  /** The Compose project: `<project>-<N>`, `<project>-<N>-e2e`, `<project>` without a task. */
  name: string;
  /** A service's address host: `<service>.<N>.<project>.localhost`, e2e — `<service>.e2e.<N>.<project>.localhost`. */
  host: (service: string) => string;
}

/** The stack of task `task` of `project`; without a task — the main checkout's. */
export function stackOf(
  project: string,
  task: number | undefined,
  e2e = false,
): Stack {
  const n = task === undefined ? [] : [String(task)];
  const kind = e2e ? ["e2e"] : [];
  return {
    name: [project, ...n, ...kind].join("-"),
    host: (service) =>
      [dnsLabel(service), ...kind, ...n, project, "localhost"].join("."),
  };
}

/** The variable of a service for the e2e command: `TASK_ENV_<SERVICE>_<suffix>` (#393, question 7). */
const varOf = (service: string, suffix: string | number) =>
  `TASK_ENV_${service.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_${suffix}`;

/**
 * The project's settings file at `root`: `.agents/elves.json`. Not JSON or not an object — no fields, `error` says why. A copy of `manifestOf` of the github skill: task-env imports no other skill (tests/standards/scripts/skill-imports), the
 * copy answers by the same table (tests/standards/scripts/project-manifest).
 */
export function manifestOf(root: string): {
  file: string | null;
  fields: Record<string, unknown>;
  error?: string;
} {
  const file = ".agents/elves.json";
  if (!existsSync(path.join(root, file))) return { file: null, fields: {} };
  try {
    const value: unknown = JSON.parse(
      readFileSync(path.join(root, file), "utf8"),
    );
    return value && typeof value === "object" && !Array.isArray(value)
      ? { file, fields: value as Record<string, unknown> }
      : { file, fields: {}, error: "not a JSON object" };
  } catch (e) {
    return { file, fields: {}, error: (e as Error).message };
  }
}

/**
 * HTTP services of the project's stack and their ports inside the container — `env.http` of the project's settings
 * (`manifestOf`, #393, question 4): in a compose file a database's port doesn't differ from an app's. No file or no
 * field — none; a broken one — the reason, with the file read.
 */
export function httpServices(root: string): Record<string, number> | string {
  const { file, fields, error } = manifestOf(root);
  if (!file) return {};
  if (error) return `${file}: ${error}`;
  const http =
    (fields.env as { http?: unknown } | null | undefined)?.http ?? {};
  const bad = `env.http of ${file}: a service → its HTTP port in the container expected, like {"web": 3000}`;
  if (typeof http !== "object" || !http || Array.isArray(http)) return bad;
  const ports = http as Record<string, unknown>;
  return Object.values(ports).every(
    (p) => Number.isInteger(p) && (p as number) > 0 && (p as number) < 65536,
  )
    ? (ports as Record<string, number>)
    : bad;
}

/**
 * What the project's stack needs of the Docker VM, MiB — `env.memoryMb` of the project's settings, a number from the
 * project's measurement (#809, question 1); no field — undefined, a broken one — the reason.
 */
export function stackMemory(root: string): number | undefined | string {
  const { file, fields } = manifestOf(root);
  const memory = (fields.env as { memoryMb?: unknown } | null | undefined)
    ?.memoryMb;
  if (memory === undefined) return undefined;
  return Number.isInteger(memory) && (memory as number) > 0
    ? (memory as number)
    : `env.memoryMb of ${file}: what the stack needs of the Docker VM in MiB expected, a positive integer like 6144`;
}

/** Where the task's stack lives: the worktree's root, its compose files, the project's name, the task and HTTP services. */
interface Project {
  root: string;
  /** `-f` of the compose file and of the project's override file, if there is one. */
  files: string[];
  name: string;
  task: number | undefined;
  http: Record<string, number>;
  /** `env.memoryMb`: what the stack needs of the Docker VM, MiB. */
  memoryMb: number | undefined;
}

function projectOf(cwd: string, task?: number): Project | string {
  const root = git(cwd, "rev-parse", "--show-toplevel") || cwd;
  const file = COMPOSE_FILES.find((f) => existsSync(path.join(root, f)));
  if (!file)
    return `no compose file in ${root} (${COMPOSE_FILES.join(", ")}) — the task's stack is the project's Compose`;
  const extra = OVERRIDE_FILES.find((f) => existsSync(path.join(root, f)));
  const http = httpServices(root);
  if (typeof http === "string") return http;
  const memoryMb = stackMemory(root);
  if (typeof memoryMb === "string") return memoryMb;
  const files = [file, ...(extra ? [extra] : [])].flatMap((f) => ["-f", f]);
  return {
    root,
    files,
    name: projectName(root),
    task: task ?? taskBranch(currentBranch(root))?.issue,
    http,
    memoryMb,
  };
}

/** `docker compose` in cwd; vars — over the script's environment: Compose takes them into interpolation. */
const dc = (
  args: string[],
  cwd: string,
  input?: string,
  vars: Record<string, string> = {},
) =>
  spawnSync("docker", ["compose", ...args], {
    cwd,
    input,
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
    env: { ...process.env, ...vars },
  });

/**
 * The stack's addresses for Compose's interpolation (#413): `TASK_ENV_<SERVICE>_URL` of each `env.http` service — the
 * names the e2e command gets — so the compose file gives the app its own address (`APP_URL:
 * ${TASK_ENV_WEB_URL:-http://localhost:3000}`). Known before `up`: the host is the stack's, the port is the proxy's. Only
 * the environment of the script's Compose process — no file: `docker compose` by hand and CI get the compose file's
 * default.
 */
const urlVars = (project: Project, stack: Stack, env: NodeJS.ProcessEnv) =>
  Object.fromEntries(
    Object.keys(project.http).map((service) => [
      varOf(service, "URL"),
      addressUrl(stack.host(service), proxyPort(env)),
    ]),
  );

/**
 * The task stack's override — the only thing the script adds to the project's Compose: the proxy's labels for HTTP
 * services of the settings, nothing to the others (a database isn't published). The proxy's network isn't in it:
 * Compose gives a service in each of its networks the alias of its short name, and in the proxy's network same-named
 * services of two stacks would answer one name — a neighbour inside the stack (`http://storage:9000`) would reach
 * another stack by chance (#700); `upStack` joins the network itself (`joinProxy`), which doesn't guarantee the short
 * name either (#806, `shortNames`). The override goes to Compose's
 * stdin (`-f -`), not into a file: a `compose.override.yaml` would be the project's. No HTTP service in the compose
 * file — no override.
 */
function overrideOf(
  config: Config,
  http: Record<string, number>,
  stack: Stack,
  proxy: string,
): object | undefined {
  const services: Record<string, object> = {};
  for (const [service, port] of Object.entries(http)) {
    if (!config.services?.[service]) continue;
    services[service] = {
      labels: proxyLabels({
        stack: stack.name,
        service: dnsLabel(service),
        host: stack.host(service),
        port,
        network: proxy,
      }),
    };
  }
  return Object.keys(services).length ? { services } : undefined;
}

/**
 * Joins the stack's HTTP containers to the proxy's network by `docker network connect` — without the service's alias
 * (#700): in that network a container answers only to its own name `<stack>-<service>-<n>`, unique on the machine,
 * and the short name stays in the stack's own networks. Between `up --no-start` and the start: Traefik sees the
 * network on the container's start event, and the next `up` doesn't recreate a container for a network beyond its
 * config. A container already in the network is skipped. Returns the reason of the first failure.
 */
function joinProxy(
  stack: string,
  http: Record<string, number>,
  proxy: string,
): string | undefined {
  for (const c of containers(stack, true).filter((c) =>
    Object.hasOwn(http, c.Service),
  )) {
    const nets = spawnSync(
      "docker",
      ["inspect", "--format", "{{json .NetworkSettings.Networks}}", c.Name],
      { encoding: "utf8" },
    );
    if (nets.error || nets.status !== 0)
      return `docker inspect ${c.Name}: ${why(nets)}`;
    if (Object.hasOwn(JSON.parse(nets.stdout) as object, proxy)) continue;
    const r = spawnSync("docker", ["network", "connect", proxy, c.Name], {
      encoding: "utf8",
    });
    if (r.error || r.status !== 0)
      return `docker network connect ${proxy} ${c.Name}: ${why(r)}`;
  }
  return undefined;
}

/** A container of `docker compose ps --format json`. */
interface Container {
  Name: string;
  Service: string;
  State: string;
  Health?: string;
  ExitCode?: number;
  Publishers?:
    | {
        URL?: string;
        TargetPort: number;
        PublishedPort: number;
        Protocol?: string;
      }[]
    | null;
}

/** Containers of a stack by its Compose project, from any directory — Compose finds them by labels; all — stopped too. */
function containers(stack: string, all = false): Container[] {
  const r = dc(
    ["-p", stack, "ps", ...(all ? ["--all"] : []), "--format", "json"],
    "/",
  );
  const out = r.status === 0 ? r.stdout.trim() : "";
  if (!out) return [];
  // Compose prints a container per line; before 2.21 — one JSON array
  return out.startsWith("[")
    ? (JSON.parse(out) as Container[])
    : out.split("\n").map((l) => JSON.parse(l) as Container);
}

/** Did a container fail: not running, not healthy; a one-shot that exited with 0 did its job. */
const failed = (c: Container) =>
  (c.State !== "running" && !(c.State === "exited" && c.ExitCode === 0)) ||
  c.Health === "unhealthy" ||
  c.Health === "starting";

/** The last healthcheck's output of a container: why it isn't healthy. */
function healthOf(container: string): string {
  const r = spawnSync(
    "docker",
    ["inspect", "--format", "{{json .State.Health}}", container],
    { encoding: "utf8" },
  );
  try {
    const last = (
      JSON.parse(r.stdout) as { Log?: { ExitCode: number; Output: string }[] }
    ).Log?.at(-1);
    return last
      ? `exit ${last.ExitCode}${last.Output.trim() ? ` — ${last.Output.trim().split("\n").slice(-3).join(" ")}` : ""}`
      : "no result yet";
  } catch {
    return why(r);
  }
}

/**
 * A stack that didn't come up: each failed service — its state and the last lines of its log (#393, question 5); no
 * container failed (an image isn't pulled, a build broke) — Compose's own answer.
 */
function report(
  stack: string,
  r: ReturnType<typeof spawnSync>,
  env: NodeJS.ProcessEnv,
): string[] {
  const out = [`stack ${stack}: not up — ${why(r)}${hint(why(r), env)}`];
  for (const c of containers(stack, true).filter(failed)) {
    const state = [
      c.State === "exited" ? `exited (exit ${c.ExitCode})` : c.State,
      c.Health,
    ]
      .filter(Boolean)
      .join(", ");
    out.push(`✗ ${c.Service}: ${state}`);
    if (c.Health === "unhealthy")
      out.push(`    healthcheck: ${healthOf(c.Name)}`);
    const logs = dc(
      [
        "-p",
        stack,
        "logs",
        "--no-color",
        "--no-log-prefix",
        "--tail",
        LOG_TAIL,
        c.Service,
      ],
      "/",
    );
    for (const l of `${logs.stdout}${logs.stderr}`
      .trimEnd()
      .split("\n")
      .filter(Boolean))
      out.push(`    | ${l}`);
  }
  // Compose's progress lines (a resource and its step) say nothing about the failure
  const progress =
    /^\s*(?:Network|Volume|Container|Image)\s+\S+\s+(?:Creat|Start|Wait|Pull|Build|Healthy|Running|Recreat)\w*\s*$/;
  if (out.length === 1)
    for (const l of `${r.stderr ?? ""}`
      .trimEnd()
      .split("\n")
      .filter((l) => l.trim() && !progress.test(l))
      .slice(-15))
      out.push(`    | ${l}`);
  return out;
}

/** An address of a stack's service: a URL through the proxy or a published port on the loopback, with its variable. */
interface Address {
  service: string;
  value: string;
  name: string;
  note?: string;
}

/** Addresses of the running services: HTTP ones of the settings through the proxy, every published port on 127.0.0.1. */
function addressesOf(
  project: Project,
  stack: Stack,
  env: NodeJS.ProcessEnv,
): Address[] {
  const out: Address[] = [];
  const running = containers(stack.name).filter((c) => c.State === "running");
  for (const service of [...new Set(running.map((c) => c.Service))].sort()) {
    if (project.http[service])
      out.push({
        service,
        value: addressUrl(stack.host(service), proxyPort(env)),
        name: varOf(service, "URL"),
      });
    const seen = new Set<string>();
    for (const p of running.find((c) => c.Service === service)!.Publishers ??
      []) {
      const proto = p.Protocol && p.Protocol !== "tcp" ? `/${p.Protocol}` : "";
      if (!p.PublishedPort || seen.has(`${p.TargetPort}${proto}`)) continue;
      seen.add(`${p.TargetPort}${proto}`);
      const ip =
        !p.URL || p.URL === "0.0.0.0" || p.URL === "::" ? "127.0.0.1" : p.URL;
      out.push({
        service,
        value: `${ip}:${p.PublishedPort}`,
        name: varOf(
          service,
          `${p.TargetPort}${proto ? `_${p.Protocol!.toUpperCase()}` : ""}`,
        ),
        note: `→ ${p.TargetPort}${proto}`,
      });
    }
  }
  return out;
}

/** What a stack without `env.memoryMb` must find free on the Docker VM, MiB: below it nothing starts safely (#809). */
const VM_RESERVE_MB = 1024;
/** `docker run` of a present image takes under a second; the first run pulls it — longer than this, not checked. */
const VM_TIMEOUT = 30_000;

/**
 * The Docker VM's memory in MiB: `/proc/meminfo` from a one-off container isn't namespaced, it is the VM's (the host's
 * on Linux); `docker info` knows only the total. In the proxy's image — it is on the machine already, the version lives
 * in its compose file. Not read — the reason.
 */
function vmMemory(
  env: NodeJS.ProcessEnv,
): { availableMb: number; swapFreeMb: number } | string {
  const image = /^\s*image:\s*(\S+)/m.exec(
    readFileSync(PROXY_FILE, "utf8"),
  )?.[1];
  if (!image) return `no image in ${PROXY_FILE}`;
  const r = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "--network",
      "none",
      "--entrypoint",
      "cat",
      image,
      "/proc/meminfo",
    ],
    { encoding: "utf8", env, timeout: VM_TIMEOUT },
  );
  if (r.error || r.status !== 0) return why(r);
  const mib = (field: string) =>
    Math.floor(
      Number(
        new RegExp(`^${field}:\\s+(\\d+) kB`, "m").exec(r.stdout)?.[1] ?? NaN,
      ) / 1024,
    );
  const [availableMb, swapFreeMb] = [mib("MemAvailable"), mib("SwapFree")] as [
    number,
    number,
  ];
  return Number.isNaN(availableMb + swapFreeMb)
    ? "no MemAvailable or SwapFree in /proc/meminfo"
    : { availableMb, swapFreeMb };
}

/** The Compose stacks running on the VM, without the proxy: names sorted; not listed — the reason. */
function vmStacks(env: NodeJS.ProcessEnv): string {
  const r = spawnSync(
    "docker",
    [
      "ps",
      "--filter",
      `label=${PROJECT_LABEL}`,
      "--format",
      `{{.Label "${PROJECT_LABEL}"}}`,
    ],
    { encoding: "utf8", env, timeout: CONFIG_TIMEOUT },
  );
  if (r.error || r.status !== 0) return `not listed — ${why(r)}`;
  return (
    [...new Set(r.stdout.split("\n").filter((s) => s && s !== proxyName(env)))]
      .sort()
      .join(", ") || "none"
  );
}

/**
 * The gate before a stack comes up (#809): containers' limits don't protect the VM — the sum of several stacks' limits
 * is far above it, and the kernel kills the largest process, not necessarily of the stack that gave the load. Available
 * memory plus free swap against what the stack needs: `env.memoryMb`, without it — the reserve. A stack already running
 * is in the VM's numbers itself, so it isn't checked. The refusal, the `○` line of a VM that didn't answer (the bring-up
 * goes on: the gate protects neighbours, it isn't a precondition) or nothing.
 */
function vmGate(
  project: Project,
  stack: Stack,
  env: NodeJS.ProcessEnv,
): { refusal?: string; note?: string } {
  if (containers(stack.name).some((c) => c.State === "running")) return {};
  const vm = vmMemory(env);
  if (typeof vm === "string")
    return { note: `○ Docker VM memory not checked — ${vm}${hint(vm, env)}` };
  const need = project.memoryMb ?? VM_RESERVE_MB;
  const has = vm.availableMb + vm.swapFreeMb;
  if (has >= need) return {};
  const source =
    project.memoryMb === undefined
      ? " (the reserve; env.memoryMb of .agents/elves.json sets what the stack needs)"
      : "";
  return {
    refusal: `stack ${stack.name}: not started — the Docker VM lacks memory: needs ${need} MiB${source}, has ${has} MiB (available ${vm.availableMb} + free swap ${vm.swapFreeMb}); stacks on it: ${vmStacks(env)} — take down one nobody needs: task-env down <N>`,
  };
}

/**
 * Brings the stack up: the project's compose files plus the override, `up --wait` with a build — the stack runs the
 * worktree's code, not an image from another task's run. Before anything starts — the VM's memory (`vmGate`), inside
 * the machine queue: two bring-ups don't count the same free memory. The proxy goes up first when the override joins its
 * network and it isn't running (#393, question 8); a running one isn't touched. Both Compose calls get the stack's
 * addresses for interpolation — `config` too: a required `${TASK_ENV_WEB_URL:?…}` would fail it.
 */
function upStack(
  project: Project,
  stack: Stack,
  profiles: string[],
  env: NodeJS.ProcessEnv,
): { code: number; lines: string[] } {
  const vars = urlVars(project, stack, env);
  const config = dc(
    [...project.files, "--profile", "*", "config", "--format", "json"],
    project.root,
    undefined,
    vars,
  );
  if (config.error || config.status !== 0)
    return {
      code: 2,
      lines: [
        `stack ${stack.name}: not started — docker compose config: ${why(config)}${hint(why(config), env)}`,
      ],
    };
  const parsed = JSON.parse(config.stdout) as Config;
  const lines = Object.keys(project.http)
    .filter((s) => !parsed.services?.[s])
    .map(
      (s) =>
        `! env.http: service ${s} isn't in the compose file — no address for it`,
    );
  const gate = vmGate(project, stack, env);
  if (gate.refusal) return { code: 2, lines: [...lines, gate.refusal] };
  if (gate.note) lines.push(gate.note);
  const override = overrideOf(parsed, project.http, stack, proxyName(env));
  if (override) {
    const running = proxyRunning(env);
    if (typeof running === "string")
      return {
        code: 2,
        lines: [
          ...lines,
          `stack ${stack.name}: not started — Docker unavailable: ${running}${hint(running, env)}`,
        ],
      };
    if (!running) {
      const p = up(env);
      if (p.code) return { code: 2, lines: [...lines, p.out] };
    }
  }
  const args = [
    "-p",
    stack.name,
    ...project.files,
    ...(override ? ["-f", "-"] : []),
    ...profiles.flatMap((p) => ["--profile", p]),
  ];
  const input = override ? JSON.stringify(override) : undefined;
  const flags = ["--build", "--remove-orphans", "--quiet-pull"];
  if (override) {
    // created, not started: HTTP containers join the proxy's network before their start event — joinProxy
    const created = dc(
      [...args, "--progress", "plain", "up", "--no-start", ...flags],
      project.root,
      input,
      vars,
    );
    if (created.error || created.status !== 0)
      return {
        code: created.error ? 2 : 1,
        lines: [...lines, ...report(stack.name, created, env)],
      };
    const joined = joinProxy(stack.name, project.http, proxyName(env));
    if (joined)
      return {
        code: 1,
        lines: [
          ...lines,
          `stack ${stack.name}: not up — ${joined}${hint(joined, env)}`,
        ],
      };
  }
  const r = dc(
    [
      ...args,
      "--progress",
      "plain",
      "up",
      "--detach",
      "--wait",
      "--wait-timeout",
      WAIT_TIMEOUT,
      ...flags,
    ],
    project.root,
    input,
    vars,
  );
  if (r.error || r.status !== 0)
    return {
      code: r.error ? 2 : 1,
      lines: [...lines, ...report(stack.name, r, env)],
    };
  return { code: 0, lines };
}

/**
 * Takes a stack down with its volumes — by the Compose project from `/`, without the compose file: it may be gone
 * already (`task close` after the worktree), and a compose file found by Compose would hide services of other profiles.
 * Compose finds the stack's containers, networks and volumes by their labels — a stack left with volumes only too.
 * withImages — the images the stack built go too (`removeImages`): `down` and `prune`; `e2e` brings its stack up anew on
 * the same images, `up --build` rebuilds them.
 */
function downStack(
  stack: string,
  env: NodeJS.ProcessEnv,
  withImages = false,
): { ok: boolean; lines: string[] } {
  const r = dc(["-p", stack, "down", "--volumes", "--remove-orphans"], "/");
  if (r.error || r.status !== 0)
    return {
      ok: false,
      lines: [`! stack ${stack}: not removed — ${why(r)}${hint(why(r), env)}`],
    };
  if (!withImages)
    return { ok: true, lines: [`+ stack ${stack}: down, with its volumes`] };
  const images = removeImages(stack, env);
  const removed = images.removed.length
    ? ` and ${images.removed.length === 1 ? "image" : "images"} ${images.removed.join(", ")}`
    : "";
  return {
    ok: images.ok,
    lines: [
      `+ stack ${stack}: down, with its volumes${removed}`,
      ...images.lines,
    ],
  };
}

/** The label Compose marks a stack's containers, volumes and networks with — and the images it built: the Compose project. */
const PROJECT_LABEL = "com.docker.compose.project";

/**
 * Removes the images a stack built — Compose labels a built image with the stack's project (#807; Compose 5.6), a pulled
 * one (a database, a broker, a base) has no such label and stays. A compose file may tag a built image by the stack
 * (`image: app/web:${COMPOSE_PROJECT_NAME}` — a parallel stack's build doesn't move a machine-wide tag to another
 * tree's code), and such an image outlives its stack: a shared tag's previous build lost its name and went by itself.
 * By reference, `repo:tag` (a dangling one — by its ID), one by one, without `--force`: an image another container still
 * runs on — another stack's, a test's own — stays, named by a `○` line with the containers; another failure — a `!`
 * line. The references are sorted: the lines don't depend on Docker's order.
 */
function removeImages(
  stack: string,
  env: NodeJS.ProcessEnv,
): { removed: string[]; lines: string[]; ok: boolean } {
  const label = `label=${PROJECT_LABEL}=${stack}`;
  const list = spawnSync(
    "docker",
    [
      "image",
      "ls",
      "--filter",
      label,
      "--format",
      "{{.ID}}\t{{.Repository}}:{{.Tag}}",
    ],
    { encoding: "utf8", env, timeout: CONFIG_TIMEOUT },
  );
  if (list.error || list.status !== 0)
    return {
      removed: [],
      lines: [`! images of stack ${stack}: not listed — ${why(list)}`],
      ok: false,
    };
  const refs = new Set<string>();
  for (const row of list.stdout.split("\n").filter(Boolean)) {
    const [id, ref] = row.split("\t");
    refs.add(!ref || ref.includes("<none>") ? id! : ref);
  }
  const out = { removed: [] as string[], lines: [] as string[], ok: true };
  for (const ref of [...refs].sort()) {
    const r = spawnSync("docker", ["image", "rm", ref], {
      encoding: "utf8",
      env,
      timeout: CONFIG_TIMEOUT,
    });
    if (!r.error && r.status === 0) {
      out.removed.push(ref);
      continue;
    }
    const users = spawnSync(
      "docker",
      ["ps", "--all", "--filter", `ancestor=${ref}`, "--format", "{{.Names}}"],
      { encoding: "utf8", env, timeout: CONFIG_TIMEOUT },
    );
    const names =
      users.status === 0 ? users.stdout.split("\n").filter(Boolean).sort() : [];
    if (names.length)
      out.lines.push(
        `○ image ${ref} of stack ${stack}: left — ${names.length === 1 ? "container" : "containers"} ${names.join(", ")} ${names.length === 1 ? "uses" : "use"} it`,
      );
    else {
      out.lines.push(
        `! image ${ref} of stack ${stack}: not removed — ${why(r)}`,
      );
      out.ok = false;
    }
  }
  return out;
}

/** Compose projects on the machine → the directories of their containers; no docker — missing, Docker unavailable — the reason. */
type Machine = Map<string, Set<string>> | { missing: true } | string;

/**
 * Stacks on the machine — by the label of containers, volumes, networks and built images, not `docker compose ls`: a
 * stack whose containers are gone but volumes stay (`down` without `-v`, containers removed by hand) isn't in its list
 * (#395, question 2), nor one left with its built images only (taken down before #807). A container's directory
 * (`working_dir` — where Compose ran) tells a stack of another repository with the same name (`prune`).
 */
function machineStacks(env: NodeJS.ProcessEnv): Machine {
  const stacks = new Map<string, Set<string>>();
  const add = (name: string, dir = "") => {
    if (!name.trim()) return;
    const dirs = stacks.get(name.trim()) ?? new Set<string>();
    if (dir.trim()) dirs.add(dir.trim());
    stacks.set(name.trim(), dirs);
  };
  for (const list of [
    ["ps", "--all"],
    ["volume", "ls"],
    ["network", "ls"],
  ]) {
    const format =
      list[0] === "ps"
        ? `{{.Label "${PROJECT_LABEL}"}}\t{{.Label "${PROJECT_LABEL}.working_dir"}}`
        : `{{.Label "${PROJECT_LABEL}"}}`;
    const r = spawnSync(
      "docker",
      [...list, "--filter", `label=${PROJECT_LABEL}`, "--format", format],
      { encoding: "utf8", env, timeout: CONFIG_TIMEOUT },
    );
    if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT")
      return { missing: true };
    if (r.error || r.status !== 0) return why(r);
    for (const line of r.stdout.split("\n")) {
      const [name = "", dir] = line.split("\t");
      add(name, dir);
    }
  }
  // `image ls --format` has no labels: the IDs, then `image inspect`
  const ids = spawnSync(
    "docker",
    ["image", "ls", "--quiet", "--filter", `label=${PROJECT_LABEL}`],
    { encoding: "utf8", env, timeout: CONFIG_TIMEOUT },
  );
  if (ids.error || ids.status !== 0) return why(ids);
  const unique = [...new Set(ids.stdout.split("\n").filter(Boolean))];
  if (unique.length) {
    const r = spawnSync(
      "docker",
      [
        "image",
        "inspect",
        "--format",
        `{{index .Config.Labels "${PROJECT_LABEL}"}}`,
        ...unique,
      ],
      { encoding: "utf8", env, timeout: CONFIG_TIMEOUT },
    );
    // an image removed between the two calls — not a failure: the others are printed
    if (r.error || (r.status !== 0 && !/no such image/i.test(r.stderr)))
      return why(r);
    for (const name of r.stdout.split("\n")) add(name);
  }
  return stacks;
}

/** Address lines: the service column aligned; withVar — the variable the e2e command gets it in. */
function shown(addresses: Address[], withVar: boolean): string[] {
  const width = Math.max(0, ...addresses.map((a) => a.service.length));
  return addresses.map(
    (a) =>
      `  ${a.service.padEnd(width)}  ${a.value}${a.note ? ` ${a.note}` : ""}${withVar ? `  ${a.name}` : ""}`,
  );
}

/** `up`: the dev stack of the branch's task (without one — the main checkout's) and its addresses. */
function stackUp(
  project: Project,
  profiles: string[],
  env: NodeJS.ProcessEnv,
): number {
  const stack = stackOf(project.name, project.task);
  const r = inSlot(`up ${stack.name}`, () =>
    upStack(project, stack, profiles, env),
  );
  if (r.code)
    return (
      console.log(r.lines.join("\n")),
      stackFailed(env, "up", r.code, r.lines)
    );
  const addresses = addressesOf(project, stack, env);
  console.log(
    [
      ...r.lines,
      `stack ${stack.name}: up${addresses.length ? "" : " — no HTTP service in env.http and no published port"}`,
      ...shown(addresses, false),
    ].join("\n"),
  );
  console.log(
    `logs: docker compose -p ${stack.name} logs <service>; down: bun --no-env-file ${fileURLToPath(import.meta.url)} down${project.task === undefined ? "" : ` ${project.task}`}`,
  );
  return 0;
}

/**
 * `e2e`: the task's e2e stack anew — with clean volumes, apart from the dev stack — then the run command on the host
 * with the e2e addresses in variables; the exit code is the command's. The stack stays until the next run: a failed
 * run is examined on it.
 */
function stackE2e(
  project: Project,
  profiles: string[],
  command: string[],
  env: NodeJS.ProcessEnv,
): number {
  const stack = stackOf(project.name, project.task, true);
  const clean = downStack(stack.name, env);
  if (!clean.ok)
    return (
      console.log(clean.lines.join("\n")),
      stackFailed(env, "e2e", 2, clean.lines)
    );
  const r = inSlot(`e2e ${stack.name}`, () =>
    upStack(project, stack, profiles, env),
  );
  if (r.code)
    return (
      console.log(r.lines.join("\n")),
      stackFailed(env, "e2e", r.code, r.lines)
    );
  const addresses = addressesOf(project, stack, env);
  console.log(
    [
      ...r.lines,
      `stack ${stack.name}: up, clean volumes — TASK_ENV_PROJECT=${stack.name}`,
      ...shown(addresses, true),
    ].join("\n"),
  );
  if (!command.length) return 0;
  const vars = Object.fromEntries([
    ["TASK_ENV_PROJECT", stack.name],
    ...addresses.map((a) => [a.name, a.value]),
  ]);
  const run = spawnSync(command[0]!, command.slice(1), {
    stdio: "inherit",
    env: { ...env, ...vars },
  });
  if (run.error)
    return (
      console.log(`e2e: ${command[0]} not started — ${run.error.message}`),
      2
    );
  return run.status ?? 1;
}

/**
 * `down`: the task's stacks — dev and e2e — with their volumes and the images they built (`removeImages`), those that
 * are on the machine; stacks of other tasks aren't touched. A checkout without a compose file has no task stacks: Docker
 * isn't called — `task close` of every project calls `down`, and with Docker stopped a project without Compose would get
 * a `!` line (#395, question 4).
 */
function stackDown(
  root: string,
  task: number | undefined,
  env: NodeJS.ProcessEnv,
): number {
  if (!COMPOSE_FILES.some((f) => existsSync(path.join(root, f))))
    return (
      console.log(
        `○ no compose file in ${root} — the project has no task stacks`,
      ),
      0
    );
  const name = projectName(root);
  const stacks = [stackOf(name, task), stackOf(name, task, true)].map(
    (s) => s.name,
  );
  const machine = machineStacks(env);
  if (typeof machine === "string")
    return (
      console.log(
        `! stacks ${stacks.join(", ")}: not removed — Docker unavailable: ${machine}${hint(machine, env)}`,
      ),
      2
    );
  if (!(machine instanceof Map))
    return (console.log("○ no Docker on the machine — no task stacks"), 0);
  const present = stacks.filter((s) => machine.has(s));
  if (!present.length)
    return (
      console.log(`○ stacks ${stacks.join(", ")}: none on the machine`),
      0
    );
  const done = present.map((s) => downStack(s, env, true));
  console.log(done.flatMap((d) => d.lines).join("\n"));
  return done.every((d) => d.ok) ? 0 : 2;
}

// The checkout's GitHub repository by its origin — a copy of originRepo from skills/actuals/scripts/actuals.ts and skills/github/scripts/github.ts:
// no shared module: task-env imports no other skill (tests/standards/scripts/skill-imports); the tests/standards/scripts/origin-repo
// standard keeps the parsing identical
const ORIGIN_RE =
  /^(?:[a-z][a-z\d+.-]*:\/\/(?:[^@/\s]+@)?(?:ssh\.)?github\.com(?::\d+)?\/|(?:[^@/\s:]+@)?(?:ssh\.)?github\.com:)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i;

/** `owner/repo` of a GitHub origin URL (host github.com or ssh.github.com, any case, with a port), otherwise null. */
export function originRepo(url: string): string | null {
  const m = ORIGIN_RE.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

/** A task's state on GitHub (`gh api`): open, closed, missing — no such issue (a PR isn't a task); otherwise why not known. */
function taskState(
  repo: string,
  n: number,
  env: NodeJS.ProcessEnv,
): "open" | "closed" | "missing" | { error: string } {
  const r = spawnSync("gh", ["api", `repos/${repo}/issues/${n}`], {
    encoding: "utf8",
    env,
    timeout: 30_000,
  });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT")
    return {
      error: "gh not found — prune checks tasks on GitHub with the gh CLI",
    };
  if (r.error) return { error: r.error.message };
  if (r.status !== 0)
    return /HTTP 404|Not Found/i.test(r.stderr)
      ? "missing"
      : { error: r.stderr.trim().split("\n").at(-1) || `gh: code ${r.status}` };
  try {
    const issue = JSON.parse(r.stdout) as {
      state?: string;
      pull_request?: unknown;
    };
    if (issue.pull_request) return "missing";
    return issue.state === "closed"
      ? "closed"
      : issue.state === "open"
        ? "open"
        : { error: `gh: state ${issue.state}` };
  } catch {
    return { error: "gh printed no JSON" };
  }
}

/**
 * `prune`: stacks of the project's closed tasks left on the machine — orphans: a task closed without `task close`, a
 * close that couldn't reach Docker, a task that removed the compose file. The stacks `<project>-<N>` and
 * `<project>-<N>-e2e` of the machine (containers, volumes, networks and built images, #395, question 2); the task's state
 * — by GitHub: closed — the stacks go with their volumes and built images (#807: a stack taken down before it left its
 * images); open, not an issue, not checked — left. A stack whose containers ran in an existing directory of another
 * project — another repository with the same name (`shop-2` at the project `shop`) — left (#395, question 3). Without
 * confirmation: a closed task's stack is nobody's (#395, question 1).
 */
function prune(root: string, env: NodeJS.ProcessEnv): number {
  const name = projectName(root);
  const machine = machineStacks(env);
  if (typeof machine === "string")
    return (
      console.log(
        `! prune: Docker unavailable — ${machine}${hint(machine, env)}`,
      ),
      2
    );
  if (!(machine instanceof Map))
    return (console.log("○ no Docker on the machine — no task stacks"), 0);
  const re = new RegExp(`^${name}-(\\d+)(-e2e)?$`);
  const found = [...machine.keys()]
    .map((stack) => ({ stack, m: re.exec(stack) }))
    .filter((x) => x.m)
    .map(({ stack, m }) => ({ stack, task: Number(m![1]), e2e: !!m![2] }))
    .sort((a, b) => a.task - b.task || Number(a.e2e) - Number(b.e2e));
  if (!found.length)
    return (console.log(`○ no stacks of ${name} tasks on the machine`), 0);
  const repo = originRepo(git(root, "remote", "get-url", "origin"));
  if (!repo)
    return (
      console.log(
        `! prune: the origin of ${root} isn't a GitHub repository — task states can't be checked; left: ${found.map((f) => f.stack).join(", ")}`,
      ),
      2
    );
  const states = new Map<number, ReturnType<typeof taskState>>();
  let ok = true;
  for (const { stack, task } of found) {
    const other = [...machine.get(stack)!].find(
      (dir) => existsSync(dir) && projectName(dir) !== name,
    );
    if (other) {
      console.log(
        `○ stack ${stack}: its containers are from ${other} — another project, left`,
      );
      continue;
    }
    if (!states.has(task)) states.set(task, taskState(repo, task, env));
    const state = states.get(task)!;
    if (state === "closed") {
      const d = downStack(stack, env, true);
      const [first = "", ...rest] = d.lines;
      console.log(
        [
          first.startsWith("+") ? `${first} — task #${task} is closed` : first,
          ...rest,
        ].join("\n"),
      );
      ok &&= d.ok;
    } else if (state === "open")
      console.log(`○ stack ${stack}: task #${task} is open — left`);
    else if (state === "missing")
      console.log(`○ stack ${stack}: no task #${task} in ${repo} — left`);
    else {
      console.log(
        `! stack ${stack}: task #${task} not checked — ${state.error}; left`,
      );
      ok = false;
    }
  }
  return ok ? 0 : 2;
}

/** `--profile <name>` options of `up` and `e2e` before the command: the profiles and what follows them. */
function profilesOf(
  args: string[],
): { profiles: string[]; rest: string[] } | undefined {
  const profiles: string[] = [];
  let i = 0;
  for (; i < args.length && args[i] !== "--"; i++) {
    if (args[i] !== "--profile" || !args[i + 1]) return undefined;
    profiles.push(args[++i]!);
  }
  return { profiles, rest: args.slice(i + 1) };
}

/**
 * The task of a checkout without a task branch — `ELVES_TASK=<N>`: `pr premerge` of the github skill checks the merge
 * in a temporary worktree on a detached HEAD and gives the PR's task (#759) — `up`, `e2e` and `down` without a number
 * take its stack instead of refusing. A task branch comes first; not a positive number — none.
 */
export const TASK_VAR = "ELVES_TASK";
/**
 * The file a stack command that didn't bring the stack up appends its reason to — `ELVES_TASK_ENV_FAILED=<file>`:
 * `pr premerge` tells «couldn't check» from a red check by it (#759) — a test that failed on the connection says
 * nothing about the stack.
 */
export const FAILED_VAR = "ELVES_TASK_ENV_FAILED";
const taskOfEnv = (env: NodeJS.ProcessEnv) =>
  /^[1-9]\d*$/.test(env[TASK_VAR] ?? "") ? Number(env[TASK_VAR]) : undefined;

/** A stack that didn't come up — its reason into FAILED_VAR, if given; the code as is. */
function stackFailed(
  env: NodeJS.ProcessEnv,
  group: string,
  code: number,
  lines: string[],
): number {
  const file = env[FAILED_VAR];
  const why =
    lines
      .filter((l) => l.trim())
      .slice(-3)
      .join(" / ") || `code ${code}`;
  if (file && code !== 0)
    appendFileSync(
      file,
      `${why.startsWith("task-env ") ? "" : `task-env ${group}: `}${why}\n`,
    );
  return code;
}

/** The stack commands: undefined — not one of them or wrong arguments. */
function stackCommand(
  group: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): number | undefined {
  if (
    group !== "up" &&
    group !== "e2e" &&
    group !== "down" &&
    group !== "prune"
  )
    return undefined;
  if (group === "down" || group === "prune") {
    if (
      group === "prune"
        ? args.length
        : args.length > 1 || (args[0] && !/^\d+$/.test(args[0]))
    )
      return undefined;
    // the stacks are found by the Compose project: the task's worktree may be gone already
    const root =
      git(process.cwd(), "rev-parse", "--show-toplevel") || process.cwd();
    if (group === "prune") return prune(root, env);
    const branch = taskBranch(currentBranch(root))?.issue ?? taskOfEnv(env);
    if (!args[0] && branch === undefined) {
      const refusal = noTaskRefusal(root, "down");
      if (refusal) return (console.log(refusal), 2);
    }
    return stackDown(root, args[0] ? Number(args[0]) : branch, env);
  }
  const given =
    group === "up" && /^\d+$/.test(args[0] ?? "") ? Number(args[0]) : undefined;
  const opts = profilesOf(given === undefined ? args : args.slice(1));
  if (!opts || (group === "up" && opts.rest.length)) return undefined;
  const root =
    git(process.cwd(), "rev-parse", "--show-toplevel") || process.cwd();
  const number =
    given ?? (taskBranch(currentBranch(root)) ? undefined : taskOfEnv(env));
  if (number === undefined) {
    const refusal = noTaskRefusal(root, group);
    if (refusal)
      return (console.log(refusal), stackFailed(env, group, 2, [refusal]));
  }
  const project = projectOf(process.cwd(), number);
  if (typeof project === "string")
    return (
      console.log(`task-env ${group}: ${project}`),
      stackFailed(env, group, 2, [project])
    );
  return group === "up"
    ? stackUp(project, opts.profiles, env)
    : stackE2e(project, opts.profiles, opts.rest, env);
}

const COMMANDS: Record<string, (env: NodeJS.ProcessEnv) => Result> = {
  up,
  down,
};

export function main(argv: string[]): number {
  const help = helpOf(argv);
  if (help) return (process.stdout.write(help + "\n"), 0);
  const command = commandOf(argv);
  const usage = () => (
    process.stderr.write(`${command ? HELP[command] : OVERVIEW}\n`),
    2
  );
  if (!command) return usage();
  const [group, cmd = "", ...rest] = argv;
  if (group === "check" && !rest.length && !cmd.startsWith("-"))
    return check(path.resolve(cmd || "."));
  const stack = stackCommand(group!, argv.slice(1), process.env);
  if (stack !== undefined) return stack;
  const fn = group === "proxy" && !rest.length ? COMMANDS[cmd] : undefined;
  if (!fn) return usage();
  const r = fn(process.env);
  (r.code === 2 ? process.stderr : process.stdout).write(r.out + "\n");
  return r.code;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
