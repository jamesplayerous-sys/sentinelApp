import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { CoverageAssets } from "../types.js";

export interface AssetCapture {
  stationId: string;
  captureId: string;
  images: {
    rgb: Buffer;
    ndsi: Buffer;
    thumbnail: Buffer;
  };
}

export type RetainedCaptureIds = ReadonlyMap<string, ReadonlySet<string>>;

export function rawAssetUrls(stationId: string, captureId: string): CoverageAssets {
  const repository = process.env.GITHUB_REPOSITORY ?? process.env.ASSETS_REPOSITORY;
  if (!repository) {
    throw new Error("Set GITHUB_REPOSITORY or ASSETS_REPOSITORY to build image URLs.");
  }

  const parts = repository.split("/");
  if (parts.length !== 2 || parts.some((part) => !/^[A-Za-z0-9_.-]+$/.test(part))) {
    throw new Error("Repository must have the owner/repo format.");
  }
  if (!/^[a-z0-9-]+$/.test(stationId) || !/^[a-f0-9]{64}$/.test(captureId)) {
    throw new Error("Invalid station or capture ID for asset URL.");
  }

  const baseUrl = `https://raw.githubusercontent.com/${parts[0]}/${parts[1]}/assets/satellite/${stationId}/${captureId}`;
  return {
    rgbUrl: `${baseUrl}/rgb.png?v=2`,
    ndsiOverlayUrl: `${baseUrl}/ndsi.png?v=2`,
    thumbnailUrl: `${baseUrl}/thumb.jpg?v=2`,
  };
}

export async function publishAssetsBranch(
  captures: readonly AssetCapture[],
  retainedCaptureIds: RetainedCaptureIds,
): Promise<boolean> {
  if (captures.length === 0) return false;

  const repositoryRoot = process.env.GITHUB_WORKSPACE ?? process.cwd();
  const temporaryRoot = await mkdtemp(join(tmpdir(), "sentinel-assets-"));
  const worktreePath = join(temporaryRoot, "worktree");
  let worktreeAdded = false;

  try {
    const remoteBranch = await git(
      ["ls-remote", "--heads", "origin", "refs/heads/assets"],
      repositoryRoot,
    );
    if (remoteBranch.trim()) {
      await git(
        ["fetch", "origin", "+refs/heads/assets:refs/remotes/origin/assets"],
        repositoryRoot,
      );
      await git(
        ["worktree", "add", "--detach", worktreePath, "refs/remotes/origin/assets"],
        repositoryRoot,
      );
    } else {
      await git(
        [
          "worktree",
          "add",
          "--orphan",
          "-b",
          `assets-init-${randomUUID()}`,
          worktreePath,
        ],
        repositoryRoot,
      );
    }
    worktreeAdded = true;

    await pruneAssetFolders(worktreePath, retainedCaptureIds);
    for (const capture of captures) {
      validateCapturePath(capture.stationId, capture.captureId);
      const directory = join(
        worktreePath,
        "satellite",
        capture.stationId,
        capture.captureId,
      );
      await mkdir(directory, { recursive: true });
      await Promise.all([
        writeFile(join(directory, "rgb.png"), capture.images.rgb),
        writeFile(join(directory, "ndsi.png"), capture.images.ndsi),
        writeFile(join(directory, "thumb.jpg"), capture.images.thumbnail),
      ]);
    }

    await git(["add", "--all", "--", "satellite"], worktreePath);
    const changes = await git(["status", "--porcelain"], worktreePath);
    if (!changes.trim()) return false;

    await git(["config", "user.name", "github-actions[bot]"], worktreePath);
    await git(
      ["config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"],
      worktreePath,
    );
    await git(
      ["commit", "-m", `Publish ${captures.length} satellite capture(s)`],
      worktreePath,
    );
    await git(["push", "origin", "HEAD:refs/heads/assets"], worktreePath);
    return true;
  } finally {
    if (worktreeAdded) {
      await git(["worktree", "remove", "--force", worktreePath], repositoryRoot);
    }
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}

async function pruneAssetFolders(
  worktreePath: string,
  retainedCaptureIds: RetainedCaptureIds,
): Promise<void> {
  const satelliteRoot = join(worktreePath, "satellite");
  await mkdir(satelliteRoot, { recursive: true });
  for (const [stationId, retainedIds] of retainedCaptureIds) {
    if (!/^[a-z0-9-]+$/.test(stationId)) {
      throw new Error(`Invalid station ID for asset retention: ${stationId}`);
    }
    const stationPath = join(satelliteRoot, stationId);
    let entries;
    try {
      entries = await readdir(stationPath, { withFileTypes: true });
    } catch (error) {
      if (isMissingPath(error)) continue;
      throw error;
    }

    for (const entry of entries) {
      if (entry.isDirectory() && !retainedIds.has(entry.name)) {
        await rm(join(stationPath, entry.name), { recursive: true, force: true });
      }
    }
  }
}

function validateCapturePath(stationId: string, captureId: string): void {
  if (!/^[a-z0-9-]+$/.test(stationId) || !/^[a-f0-9]{64}$/.test(captureId)) {
    throw new Error("Invalid station or capture ID for asset path.");
  }
}

function isMissingPath(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

function git(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd, encoding: "utf8", maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new Error(`git ${args[0]} failed: ${stderr.trim() || error.message}`, {
              cause: error,
            }),
          );
          return;
        }
        resolve(stdout);
      },
    );
  });
}
