/**
 * Spike 3 — two-phase Docker sandbox (reference for src/sandbox/docker.ts, Phase 1 Infra).
 *
 * Usage: pnpm tsx scripts/spikes/spike3-docker.ts
 *
 * Phase A (prepareRepo): `docker build` from a Dockerfile passed on stdin (the repo's own
 *   Dockerfile is never used). Network is allowed ONLY here, for `npm ci --ignore-scripts`.
 * Phase B (exec): every command runs in a fresh hardened throwaway container with
 *   --network none, read-only rootfs, no caps, nobody user, pid/mem/cpu limits,
 *   a wall-clock timeout and a stdout/stderr byte cap. `docker rm -f` always runs in finally.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const BASE_IMAGE = "node:24-bookworm-slim";
const LABEL = "bp.spike=spike3";
const MAX_OUTPUT_BYTES = 16_384;
const DEFAULT_TIMEOUT_MS = 30_000;

const HARDENING = [
  "--network", "none",
  "--read-only",
  "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m",
  "--cap-drop=ALL",
  "--security-opt", "no-new-privileges",
  "--user", "65534:65534",
  "--pids-limit", "64",
  "--memory", "512m",
  "--cpus", "1",
];

function docker(args: string[], input?: string) {
  const r = spawnSync("docker", args, { input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function prepareRepo(repoDir: string, tag: string) {
  const dockerfile = [
    `FROM ${BASE_IMAGE}`,
    "WORKDIR /repo",
    "COPY . .",
    "RUN npm ci --ignore-scripts --no-audit --no-fund",
  ].join("\n");
  const t0 = performance.now();
  // `-f -` = Dockerfile from stdin; the repo's own Dockerfile/.dockerignore content is not trusted.
  const r = docker(["build", "-q", "--label", LABEL, "-t", tag, "-f", "-", repoDir], dockerfile);
  return { ...r, ms: Math.round(performance.now() - t0) };
}

interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  ms: number;
}

function capPush(buf: { bytes: number; chunks: Buffer[]; truncated: boolean }, chunk: Buffer) {
  const room = MAX_OUTPUT_BYTES - buf.bytes;
  if (room <= 0) {
    buf.truncated = true;
    return;
  }
  const take = chunk.subarray(0, room);
  buf.chunks.push(take);
  buf.bytes += take.length;
  if (take.length < chunk.length) buf.truncated = true;
}

async function exec(image: string, cmd: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<ExecResult> {
  const name = `bp-exec-${randomUUID()}`;
  const t0 = performance.now();
  const out = { bytes: 0, chunks: [] as Buffer[], truncated: false };
  const err = { bytes: 0, chunks: [] as Buffer[], truncated: false };
  let timedOut = false;
  try {
    const child = spawn(
      "docker",
      ["run", "--name", name, "--label", LABEL, ...HARDENING, "--workdir", "/repo", image, "sh", "-c", cmd],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    child.stdout.on("data", (c: Buffer) => capPush(out, c));
    child.stderr.on("data", (c: Buffer) => capPush(err, c));
    const timer = setTimeout(() => {
      timedOut = true;
      spawnSync("docker", ["kill", name]);
    }, timeoutMs);
    const exitCode: number | null = await new Promise((res) => child.on("close", (code) => res(code)));
    clearTimeout(timer);
    return {
      exitCode,
      stdout: Buffer.concat(out.chunks).toString("utf8"),
      stderr: Buffer.concat(err.chunks).toString("utf8"),
      truncated: out.truncated || err.truncated,
      timedOut,
      ms: Math.round(performance.now() - t0),
    };
  } finally {
    spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
  }
}

const results: Record<string, { pass: boolean; detail: string }> = {};
const check = (name: string, pass: boolean, detail: string) => {
  results[name] = { pass, detail };
  console.log(`${pass ? "PASS" : "FAIL"} ${name}: ${detail}`);
};

const repoDir = mkdtempSync(join(tmpdir(), "bp-spike3-repo-"));
const tag = `bp-prep-spike3-${randomUUID().slice(0, 8)}`;
try {
  writeFileSync(
    join(repoDir, "package.json"),
    JSON.stringify({ name: "spike3", version: "1.0.0", private: true, dependencies: { ms: "2.1.3" } }),
  );
  // Tiny real lockfile for ms@2.1.3 (generated with `npm install --package-lock-only`).
  const lock = spawnSync("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: repoDir,
    encoding: "utf8",
  });
  if (lock.status !== 0) throw new Error(`lockfile generation failed: ${lock.stderr}`);
  // A hostile postinstall that must NOT run in Phase A.
  writeFileSync(
    join(repoDir, "package.json"),
    JSON.stringify({
      name: "spike3", version: "1.0.0", private: true,
      scripts: { postinstall: "echo PWNED > /repo/postinstall-ran" },
      dependencies: { ms: "2.1.3" },
    }),
  );
  writeFileSync(join(repoDir, "repro.mjs"), "import ms from 'ms'; console.log('ms=' + ms('2h'));\n");

  const prep = prepareRepo(repoDir, tag);
  check("phaseA.prepareRepo", prep.code === 0, `docker build exit=${prep.code} in ${prep.ms}ms ${prep.stderr.slice(0, 200)}`);

  const a = await exec(tag, "node repro.mjs");
  check("phaseB.a.node_modules_offline", a.exitCode === 0 && a.stdout.includes("ms=7200000"), `exit=${a.exitCode} out=${JSON.stringify(a.stdout.trim())} ${a.ms}ms`);

  const scripts = await exec(tag, "test ! -e /repo/postinstall-ran && echo NO-POSTINSTALL");
  check("phaseA.ignore_scripts", scripts.stdout.includes("NO-POSTINSTALL"), `out=${JSON.stringify(scripts.stdout.trim())}`);

  const b = await exec(
    tag,
    `node -e "fetch('https://example.com').then(()=>{console.log('NET-OK')}).catch(e=>{console.log('NET-BLOCKED', e.cause?.code ?? e.message); process.exit(3)})"`,
  );
  check("phaseB.b.network_none", b.exitCode === 3 && b.stdout.includes("NET-BLOCKED"), `exit=${b.exitCode} out=${JSON.stringify(b.stdout.trim())}`);

  const c = await exec(tag, "echo x > /repo/pwn.txt; echo rc=$?; echo y > /tmp/ok && cat /tmp/ok");
  check(
    "phaseB.c.read_only_rootfs",
    c.stdout.includes("rc=1") || c.stdout.includes("rc=2") ? c.stdout.includes("y") : false,
    `out=${JSON.stringify(c.stdout.trim())} err=${JSON.stringify(c.stderr.trim().slice(0, 120))}`,
  );

  const noexec = await exec(tag, "printf '#!/bin/sh\\necho RAN' > /tmp/x.sh && chmod +x /tmp/x.sh && /tmp/x.sh; echo rc=$?");
  check("phaseB.tmp_noexec", !noexec.stdout.includes("RAN") && /rc=12[0-9]/.test(noexec.stdout), `out=${JSON.stringify(noexec.stdout.trim())}`);

  const who = await exec(tag, "id -u; id -g; cat /proc/self/status | grep -E '^CapEff|^NoNewPrivs'");
  check(
    "phaseB.user_caps",
    who.stdout.includes("65534") && /CapEff:\s+0+\b/.test(who.stdout) && /NoNewPrivs:\s+1/.test(who.stdout),
    JSON.stringify(who.stdout.trim().replace(/\s+/g, " ")),
  );

  const big = await exec(tag, `node -e "process.stdout.write('A'.repeat(100000))"`);
  check("phaseB.output_cap_16KB", big.truncated && big.stdout.length === MAX_OUTPUT_BYTES, `stdoutBytes=${big.stdout.length} truncated=${big.truncated}`);

  const slow = await exec(tag, `node -e "setInterval(()=>{},1000)"`, 3_000);
  check("phaseB.timeout", slow.timedOut && slow.ms < 8_000, `timedOut=${slow.timedOut} exit=${slow.exitCode} ${slow.ms}ms (spike uses 3s; contract default 30s)`);

  const pids = await exec(tag, `node -e "const {spawn}=require('child_process');let n=0,e=0;for(let i=0;i<200;i++){try{const c=spawn('sleep',['5']);c.on('error',()=>e++);n++}catch{e++}}setTimeout(()=>{console.log('spawned='+n+' errors='+e);process.exit(0)},1500)"`);
  check("phaseB.pids_limit", /errors=[1-9]/.test(pids.stdout), JSON.stringify(pids.stdout.trim()));
} finally {
  rmSync(repoDir, { recursive: true, force: true });
  docker(["image", "rm", "-f", tag]);
  const leaked = docker(["ps", "-aq", "--filter", `label=${LABEL}`]).stdout.trim();
  check("phaseB.d.zero_leaked_containers", leaked === "", `leaked=${JSON.stringify(leaked)}`);
  const failed = Object.entries(results).filter(([, r]) => !r.pass);
  console.log(failed.length === 0 ? "SPIKE3 PASS" : `SPIKE3 FAIL (${failed.map(([k]) => k).join(", ")})`);
  if (failed.length) process.exitCode = 1;
}
