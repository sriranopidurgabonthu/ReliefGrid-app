import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const windows = process.platform === "win32";
const localPython = join(process.cwd(), ".venv", windows ? "Scripts/python.exe" : "bin/python");
const python = existsSync(localPython) ? localPython : (windows ? "python" : "python3");
const args = ["-m", "uvicorn", "backend.main:app", "--host", "127.0.0.1", "--port", "8010"];
if (process.argv.includes("--reload")) args.push("--reload");

const child = spawn(python, args, { stdio: "inherit", cwd: process.cwd() });
child.on("error", error => {
  console.error(`Could not start the API with ${python}: ${error.message}`);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
