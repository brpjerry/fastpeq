// Finds or downloads the msedgedriver that drives the app's WebView2.
//
// The driver only talks to its own major version, and what has to match is the
// WebView2 runtime. That is not the Edge browser: the two update separately and can be
// a major version apart, on a PC as well as on GitHub's runners.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// GitHub's own runners are thrown away after a run and run every app elevated, unlike a PC
// or a self-hosted runner.
export const onHostedRunner = process.env.RUNNER_ENVIRONMENT === "github-hosted";

const DOWNLOADS = "https://msedgedriver.microsoft.com";
const RUNTIME_KEY = "Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";

// The installed runtime's version, e.g. "158.0.4370.61". It is registered for the whole
// machine, or for the user alone when it was installed without admin rights.
function runtimeVersion() {
  for (const root of ["HKLM\\SOFTWARE\\WOW6432Node", "HKCU\\Software"]) {
    try {
      const out = execFileSync("reg", ["query", `${root}\\${RUNTIME_KEY}`, "/v", "pv"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      const version = out.match(/\d+(\.\d+){3}/)?.[0];
      if (version && version !== "0.0.0.0") return version;
    } catch {
      // Not registered here; try the next root.
    }
  }
  throw new Error("No WebView2 runtime found. Install it, then run the E2E smokes again.");
}

// Null when there is no driver yet, or only the rest of an interrupted download.
function driverVersion(driver) {
  try {
    return execFileSync(driver, ["--version"], { encoding: "utf8" }).match(/\d+(\.\d+){3}/)?.[0];
  } catch {
    return null;
  }
}

const major = (version) => version?.split(".")[0];

async function download(version) {
  const response = await fetch(`${DOWNLOADS}/${version}/edgedriver_win64.zip`);
  return response.ok ? Buffer.from(await response.arrayBuffer()) : null;
}

// Not every runtime build has a driver of its own, so fall back to the newest driver of
// the same major version.
async function newestDriver(majorVersion) {
  const response = await fetch(`${DOWNLOADS}/LATEST_RELEASE_${majorVersion}_WINDOWS`);
  if (!response.ok) return null;
  return download((await response.text()).replace(/[^\d.]/g, "")); // UTF-16 with a BOM
}

/** Makes sure `driver` matches the WebView2 runtime, downloading it if it doesn't. */
export async function ensureDriver(driver) {
  const runtime = runtimeVersion();
  const current = driverVersion(driver);
  if (major(current) === major(runtime)) return;

  console.log(`WebView2 runtime ${runtime}, msedgedriver ${current ?? "missing"}: downloading`);
  const zip = (await download(runtime)) ?? (await newestDriver(major(runtime)));
  if (!zip) throw new Error(`No msedgedriver for WebView2 runtime ${runtime} at ${DOWNLOADS}`);
  const dir = path.dirname(driver);
  fs.mkdirSync(dir, { recursive: true });
  const archive = path.join(dir, "edgedriver.zip");
  fs.writeFileSync(archive, zip);
  // Windows' own tar unpacks zip files; Git's tar, which may come first in PATH, doesn't.
  const tar = path.join(process.env.SystemRoot, "System32", "tar.exe");
  execFileSync(tar, ["-xf", archive, "-C", dir]);
  fs.rmSync(archive);
}

/**
 * Lets the driver reach the app on GitHub's runners.
 *
 * msedgedriver asks the app for a debugging port through a WEBVIEW2_* environment
 * variable. WebView2 ignores those in an elevated app, which every app on a runner is,
 * and then no session starts ("DevToolsActivePort file doesn't exist"). The machine-wide
 * policy still counts, so set the same flag there. Only on a runner: on a PC the policy
 * would stay behind and open a debugging port in the installed app.
 * https://learn.microsoft.com/microsoft-edge/webview2/concepts/security#for-an-elevated-host-app-use-appropriate-override-flags
 */
export function allowDebuggingOnRunner(exeName) {
  if (!onHostedRunner) return;
  const policy = "HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments";
  const flag = "--remote-debugging-port=0"; // any free port; it ends up in DevToolsActivePort
  execFileSync("reg", ["add", policy, "/v", exeName, "/d", flag, "/f"]);
}
