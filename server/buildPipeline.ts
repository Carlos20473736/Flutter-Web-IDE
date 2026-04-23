import { spawn, execSync } from "child_process";
import path from "path";
import fs from "fs";
import { addBuildLog, updateProjectStatus } from "./db";

const FLUTTER_BIN = "/home/ubuntu/flutter-sdk/bin/flutter";
const PROJECTS_DIR = "/home/ubuntu/flutter-projects";
const ANDROID_SDK_DIR = "/home/ubuntu/android-sdk";
const ANDROID_DEPS_REPO = "https://github.com/Carlos20473736/Android-Studio.git";
const ANDROID_DEPS_LOCAL = "/home/ubuntu/android-studio-deps";

// In-memory event emitter for SSE
type LogListener = (data: { step: string; message: string }) => void;
const listeners = new Map<number, Set<LogListener>>();

export function subscribeToLogs(projectId: number, listener: LogListener) {
  if (!listeners.has(projectId)) {
    listeners.set(projectId, new Set());
  }
  listeners.get(projectId)!.add(listener);
  return () => {
    listeners.get(projectId)?.delete(listener);
    if (listeners.get(projectId)?.size === 0) {
      listeners.delete(projectId);
    }
  };
}

function emitLog(projectId: number, step: string, message: string) {
  const subs = listeners.get(projectId);
  if (subs) {
    subs.forEach((listener) => {
      listener({ step, message });
    });
  }
  // Also persist to DB (fire and forget)
  addBuildLog({ projectId, step: step as any, message }).catch(() => {});
}

/** Build environment with Flutter SDK, Android SDK, Java 17 */
function getBuildEnv(): Record<string, string> {
  return {
    ...process.env as Record<string, string>,
    PATH: `/home/ubuntu/flutter-sdk/bin:/usr/lib/jvm/java-17-openjdk-amd64/bin:${ANDROID_SDK_DIR}/cmdline-tools/latest/bin:${ANDROID_SDK_DIR}/platform-tools:${process.env.PATH}`,
    PUB_CACHE: "/home/ubuntu/.pub-cache",
    FLUTTER_ROOT: "/home/ubuntu/flutter-sdk",
    ANDROID_HOME: ANDROID_SDK_DIR,
    ANDROID_SDK_ROOT: ANDROID_SDK_DIR,
    JAVA_HOME: "/usr/lib/jvm/java-17-openjdk-amd64",
    // Limit Gradle JVM memory to prevent OOM daemon crashes
    GRADLE_OPTS: "-Xmx1536m -Dorg.gradle.daemon=false -Dorg.gradle.workers.max=2 -Dkotlin.daemon.jvm.options=-Xmx512m",
  };
}

function runCommand(
  cmd: string,
  args: string[],
  cwd: string,
  projectId: number,
  step: string
): Promise<number> {
  return new Promise((resolve, reject) => {
    emitLog(projectId, step, `$ ${cmd} ${args.join(" ")}\n`);

    const proc = spawn(cmd, args, {
      cwd,
      env: getBuildEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });

    proc.stdout.on("data", (data: Buffer) => {
      const text = data.toString();
      emitLog(projectId, step, text);
    });

    proc.stderr.on("data", (data: Buffer) => {
      const text = data.toString();
      emitLog(projectId, step, text);
    });

    proc.on("close", (code) => {
      resolve(code ?? 1);
    });

    proc.on("error", (err) => {
      emitLog(projectId, step, `Error: ${err.message}\n`);
      reject(err);
    });
  });
}

export function getProjectDir(projectId: number): string {
  return path.join(PROJECTS_DIR, `project_${projectId}`);
}

/**
 * Ensure Android SDK dependencies are available by pulling from the GitHub repository.
 * Downloads sdk-essential.tar.gz (build-tools, platforms, cmdline-tools, platform-tools, cmake, licenses)
 * and sdk-ndk.tar.gz (NDK 28.2 for native plugins like Firebase, Google Ads, camera, etc.)
 */
async function ensureAndroidSdkFromGit(projectId: number): Promise<void> {
  const sdkMarker = path.join(ANDROID_SDK_DIR, "licenses");
  const ndkMarker = path.join(ANDROID_SDK_DIR, "ndk");

  // If SDK + NDK already exist locally, just pull latest from git
  if (fs.existsSync(sdkMarker) && fs.existsSync(ndkMarker)) {
    emitLog(projectId, "build", "Android SDK + NDK already available locally.\n");

    // Pull latest updates from git repo in background
    try {
      if (fs.existsSync(path.join(ANDROID_DEPS_LOCAL, ".git"))) {
        emitLog(projectId, "build", "Checking for SDK updates from GitHub...\n");
        execSync("git pull --ff-only 2>&1 || true", {
          cwd: ANDROID_DEPS_LOCAL,
          timeout: 30000,
        });
      }
    } catch {
      // Ignore pull errors — we already have the SDK locally
    }
    return;
  }

  // SDK or NDK not found — clone from GitHub and extract
  emitLog(projectId, "build", "Android SDK/NDK not found. Downloading from GitHub repository...\n");
  emitLog(projectId, "build", `Repository: ${ANDROID_DEPS_REPO}\n`);

  // Clone if not already cloned
  if (!fs.existsSync(path.join(ANDROID_DEPS_LOCAL, ".git"))) {
    emitLog(projectId, "build", "Cloning Android SDK dependencies repository...\n");

    const cloneCode = await runCommand(
      "git",
      ["clone", ANDROID_DEPS_REPO, ANDROID_DEPS_LOCAL],
      "/home/ubuntu",
      projectId,
      "build"
    );

    if (cloneCode !== 0) {
      throw new Error("Failed to clone Android SDK dependencies from GitHub");
    }
  }

  // Check if LFS files need to be pulled
  const essentialTar = path.join(ANDROID_DEPS_LOCAL, "sdk-essential.tar.gz");
  const ndkTar = path.join(ANDROID_DEPS_LOCAL, "sdk-ndk.tar.gz");
  const needLfs = (!fs.existsSync(essentialTar) || fs.statSync(essentialTar).size < 1000) ||
                  (!fs.existsSync(ndkTar) || fs.statSync(ndkTar).size < 1000);

  if (needLfs) {
    emitLog(projectId, "build", "Pulling LFS files (Android SDK + NDK archives)...\n");
    const lfsCode = await runCommand(
      "git",
      ["lfs", "pull"],
      ANDROID_DEPS_LOCAL,
      projectId,
      "build"
    );

    if (lfsCode !== 0) {
      throw new Error("Failed to pull Android SDK LFS files from GitHub");
    }
  }

  fs.mkdirSync(ANDROID_SDK_DIR, { recursive: true });

  // Extract SDK essential (build-tools, platforms, cmdline-tools, platform-tools, cmake, licenses)
  if (!fs.existsSync(sdkMarker) && fs.existsSync(essentialTar)) {
    emitLog(projectId, "build", "Extracting Android SDK essential components...\n");
    const extractCode = await runCommand(
      "tar",
      ["-xzf", essentialTar, "-C", "/home/ubuntu", "--strip-components=0"],
      "/home/ubuntu",
      projectId,
      "build"
    );
    if (extractCode !== 0) {
      throw new Error("Failed to extract Android SDK from archive");
    }
    emitLog(projectId, "build", "Android SDK essential components installed.\n");
  }

  // Extract NDK (for native plugins: Firebase, Google Ads, camera, etc.)
  if (!fs.existsSync(ndkMarker) && fs.existsSync(ndkTar)) {
    emitLog(projectId, "build", "Extracting Android NDK (for native plugin support)...\n");
    const ndkExtractCode = await runCommand(
      "tar",
      ["-xzf", ndkTar, "-C", "/home/ubuntu", "--strip-components=0"],
      "/home/ubuntu",
      projectId,
      "build"
    );
    if (ndkExtractCode !== 0) {
      emitLog(projectId, "build", "Warning: Failed to extract NDK. Native plugins may not compile.\n");
    } else {
      emitLog(projectId, "build", "Android NDK installed successfully.\n");
    }
  }

  emitLog(projectId, "build", "Android SDK + NDK installed successfully from GitHub!\n");
}

/**
 * Prepare gradle.properties in the android/ folder to limit JVM memory
 * and disable the Gradle daemon. This prevents OOM crashes on low-memory servers.
 */
function prepareGradleProperties(flutterRoot: string) {
  const androidDir = path.join(flutterRoot, "android");
  if (!fs.existsSync(androidDir)) return;

  const gradlePropsPath = path.join(androidDir, "gradle.properties");
  let existingContent = "";
  if (fs.existsSync(gradlePropsPath)) {
    existingContent = fs.readFileSync(gradlePropsPath, "utf-8");
  }

  const memorySettings: Record<string, string> = {
    "org.gradle.jvmargs": "-Xmx1536m -XX:+HeapDumpOnOutOfMemoryError -Dfile.encoding=UTF-8",
    "org.gradle.daemon": "false",
    "org.gradle.parallel": "false",
    "org.gradle.workers.max": "2",
    "org.gradle.caching": "true",
    "kotlin.daemon.jvmargs": "-Xmx512m",
  };

  const lines = existingContent.split("\n");
  const existingKeys = new Set<string>();

  for (const line of lines) {
    const match = line.match(/^([^=]+)=/);
    if (match) {
      existingKeys.add(match[1].trim());
    }
  }

  let appended = "";
  for (const [key, value] of Object.entries(memorySettings)) {
    if (existingKeys.has(key)) {
      // Override existing jvmargs to limit memory
      if (key === "org.gradle.jvmargs") {
        const idx = lines.findIndex((l) => l.startsWith("org.gradle.jvmargs"));
        if (idx >= 0) {
          lines[idx] = `org.gradle.jvmargs=${value}`;
        }
      }
    } else {
      appended += `${key}=${value}\n`;
    }
  }

  let finalContent = lines.join("\n");
  if (appended) {
    finalContent = finalContent.trimEnd() + "\n\n# Added by Flutter Web IDE to prevent OOM\n" + appended;
  }

  fs.writeFileSync(gradlePropsPath, finalContent, "utf-8");
}

/**
 * Kill any lingering Gradle daemons to free memory before a new build.
 */
async function killGradleDaemons() {
  try {
    await new Promise<void>((resolve) => {
      const proc = spawn("pkill", ["-f", "GradleDaemon"], {
        stdio: "ignore",
      });
      proc.on("close", () => resolve());
      proc.on("error", () => resolve());
    });
  } catch {
    // ignore — no daemons to kill
  }
}

export async function runBuildPipeline(
  projectId: number,
  zipPath: string,
  buildType: "web" | "apk"
) {
  const projectDir = getProjectDir(projectId);
  let flutterRoot: string | null = null;

  try {
    // If zipPath is provided, do extraction. Otherwise skip to build (rebuild case).
    if (zipPath && fs.existsSync(zipPath)) {
      // Step 1: Extract
      await updateProjectStatus(projectId, "extracting");
      emitLog(projectId, "extract", "Extracting ZIP archive...\n");

      // Ensure project dir exists
      fs.mkdirSync(projectDir, { recursive: true });

      // Extract using unzip command
      const extractCode = await runCommand(
        "unzip",
        ["-o", zipPath, "-d", projectDir],
        projectDir,
        projectId,
        "extract"
      );

      if (extractCode !== 0) {
        throw new Error("Failed to extract ZIP archive");
      }

      // Find the actual Flutter project root (look for pubspec.yaml)
      flutterRoot = findFlutterRoot(projectDir);
      if (!flutterRoot) {
        throw new Error("No pubspec.yaml found in the uploaded project. Make sure it's a valid Flutter project.");
      }

      // Update localPath
      await updateProjectStatus(projectId, "extracting", { localPath: flutterRoot });

      emitLog(projectId, "extract", `Flutter project found at: ${flutterRoot}\n`);
      emitLog(projectId, "extract", "Extraction completed successfully.\n");
    } else {
      // Rebuild case: find existing project root
      emitLog(projectId, "extract", "Rebuild mode — using existing project files.\n");
      const { getProjectById: getProj } = await import("./db");
      const proj = await getProj(projectId);
      flutterRoot = proj?.localPath || findFlutterRoot(projectDir);
      if (!flutterRoot || !fs.existsSync(flutterRoot)) {
        throw new Error("Project files not found. Please re-upload the project.");
      }
    }

    // Step 2: Flutter pub get
    await updateProjectStatus(projectId, "pub_get");
    emitLog(projectId, "pub_get", "Installing dependencies...\n");

    const pubGetCode = await runCommand(
      FLUTTER_BIN,
      ["pub", "get"],
      flutterRoot,
      projectId,
      "pub_get"
    );

    if (pubGetCode !== 0) {
      throw new Error("flutter pub get failed");
    }

    emitLog(projectId, "pub_get", "Dependencies installed successfully.\n");

    // Step 3: Build
    await updateProjectStatus(projectId, "building");
    emitLog(projectId, "build", `Starting flutter build ${buildType}...\n`);

    // For APK builds: ensure Android SDK from Git, prepare gradle.properties, kill old daemons
    if (buildType === "apk") {
      emitLog(projectId, "build", "Preparing Android SDK dependencies from GitHub...\n");
      await ensureAndroidSdkFromGit(projectId);
      emitLog(projectId, "build", "Configuring Gradle memory limits (1.5GB max) to prevent OOM...\n");
      prepareGradleProperties(flutterRoot);
      await killGradleDaemons();
    }

    let buildArgs: string[];
    if (buildType === "web") {
      buildArgs = ["build", "web", "--release"];
    } else {
      buildArgs = ["build", "apk", "--release"];
    }

    const buildCode = await runCommand(
      FLUTTER_BIN,
      buildArgs,
      flutterRoot,
      projectId,
      "build"
    );

    if (buildCode !== 0) {
      throw new Error(`flutter build ${buildType} failed`);
    }

    emitLog(projectId, "build", `Build ${buildType} completed successfully!\n`);

    // Step 4: Complete - determine output path
    let outputPath: string;
    if (buildType === "web") {
      outputPath = path.join(flutterRoot, "build", "web");
    } else {
      outputPath = path.join(flutterRoot, "build", "app", "outputs", "flutter-apk", "app-release.apk");
    }

    await updateProjectStatus(projectId, "completed", {
      buildOutputUrl: outputPath,
      localPath: flutterRoot,
    });

    emitLog(projectId, "complete", `Build artifact available at: ${outputPath}\n`);
    emitLog(projectId, "complete", "Pipeline completed successfully!\n");

  } catch (error: any) {
    const errorMsg = error.message || "Unknown error";
    emitLog(projectId, "error", `Pipeline failed: ${errorMsg}\n`);
    await updateProjectStatus(projectId, "failed", { errorMessage: errorMsg });
  }
}

function findFlutterRoot(dir: string): string | null {
  // Check current dir
  if (fs.existsSync(path.join(dir, "pubspec.yaml"))) {
    return dir;
  }

  // Check one level deep (common when ZIP contains a folder)
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const subDir = path.join(dir, entry.name);
        if (fs.existsSync(path.join(subDir, "pubspec.yaml"))) {
          return subDir;
        }
      }
    }
  } catch {
    // ignore
  }

  return null;
}

export function getFileTree(dirPath: string, basePath: string = ""): any[] {
  const result: any[] = [];
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    // Sort: directories first, then files, alphabetically
    const sorted = entries.sort((a, b) => {
      if (a.isDirectory() && !b.isDirectory()) return -1;
      if (!a.isDirectory() && b.isDirectory()) return 1;
      return a.name.localeCompare(b.name);
    });

    for (const entry of sorted) {
      const relativePath = basePath ? `${basePath}/${entry.name}` : entry.name;
      // Skip heavy directories
      if (["build", ".dart_tool", ".idea", ".git", "node_modules", ".pub-cache", ".packages"].includes(entry.name)) {
        result.push({
          name: entry.name,
          path: relativePath,
          type: "directory",
          children: [],
          collapsed: true,
        });
        continue;
      }

      if (entry.isDirectory()) {
        result.push({
          name: entry.name,
          path: relativePath,
          type: "directory",
          children: getFileTree(path.join(dirPath, entry.name), relativePath),
        });
      } else {
        result.push({
          name: entry.name,
          path: relativePath,
          type: "file",
        });
      }
    }
  } catch {
    // ignore errors
  }
  return result;
}

export function readProjectFile(projectDir: string, filePath: string): string | null {
  try {
    const fullPath = path.join(projectDir, filePath);
    // Security: ensure we don't escape project dir
    const resolved = path.resolve(fullPath);
    if (!resolved.startsWith(path.resolve(projectDir))) {
      return null;
    }
    return fs.readFileSync(resolved, "utf-8");
  } catch {
    return null;
  }
}

export function writeProjectFile(projectDir: string, filePath: string, content: string): boolean {
  try {
    const fullPath = path.join(projectDir, filePath);
    const resolved = path.resolve(fullPath);
    if (!resolved.startsWith(path.resolve(projectDir))) {
      return false;
    }
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, content, "utf-8");
    return true;
  } catch {
    return false;
  }
}
