#!/usr/bin/env python3
"""Cache AACR PR code as complete, split-scoped refs in shared bare repositories."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parents[1]
SPLIT_PATH = ROOT / "benchmark-results" / "aacr-pr-split.json"
CACHE_ROOT = ROOT / "benchmark-results" / "aacr-code-cache"
REPOSITORY_ROOT = CACHE_ROOT / "repositories"
MANIFEST_ROOT = CACHE_ROOT / "manifests"
SPLITS = ("development", "validation", "test")
GIT_TIMEOUT_SECONDS = 60 * 60
TRANSIENT_GIT_ERROR = re.compile(
    r"could not connect|failed to connect|connection (?:was )?reset|"
    r"recv failure|timed? out|early eof|rpc failed|curl \d+",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class PullRequest:
    split: str
    github_pr_url: str
    repository: str
    source_commit: str
    target_commit: str


@dataclass(frozen=True)
class CommitRef:
    split: str
    pr: PullRequest
    side: str
    commit: str
    ref: str


@dataclass
class PullRequestResult:
    pr: PullRequest
    source_tree: str | None
    target_tree: str | None
    complete: bool
    missing_objects: list[str]
    error: str | None


def run_git(
    cwd: Path | None,
    args: list[str],
    timeout: int = GIT_TIMEOUT_SECONDS,
) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["GIT_NO_LAZY_FETCH"] = "1"
    env["GIT_TERMINAL_PROMPT"] = "0"
    return subprocess.run(
        ["git", *args],
        cwd=str(cwd) if cwd else str(ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        env=env,
        check=False,
    )


def git_output(cwd: Path, args: list[str], timeout: int = 300) -> str:
    result = run_git(cwd, args, timeout)
    if result.returncode:
        raise RuntimeError((result.stderr or result.stdout).strip())
    return result.stdout.strip()


def try_git(cwd: Path, args: list[str], timeout: int = GIT_TIMEOUT_SECONDS) -> subprocess.CompletedProcess[str]:
    try:
        return run_git(cwd, args, timeout)
    except subprocess.TimeoutExpired as error:
        return subprocess.CompletedProcess(
            ["git", *args],
            124,
            "",
            "command timed out after " + str(error.timeout) + " seconds",
        )


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--split",
        choices=(*SPLITS, "all"),
        default="all",
        help="split to cache; defaults to all three splits",
    )
    parser.add_argument("--workers", type=int, default=2, choices=range(1, 5))
    return parser.parse_args()


def load_pull_requests(selected_splits: tuple[str, ...]) -> dict[str, list[PullRequest]]:
    manifest = json.loads(SPLIT_PATH.read_text(encoding="utf-8"))
    if manifest.get("format") != "aacr-pr-split-v2":
        raise ValueError("unsupported AACR split manifest")

    by_repository: dict[str, list[PullRequest]] = {}
    for split in selected_splits:
        for item in manifest["splits"][split]["pullRequests"]:
            pr = PullRequest(
                split=split,
                github_pr_url=item["githubPrUrl"],
                repository=item["repository"],
                source_commit=item["sourceCommit"],
                target_commit=item["targetCommit"],
            )
            if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", pr.repository):
                raise ValueError("invalid repository name: " + pr.repository)
            if not re.fullmatch(r"[0-9a-fA-F]{40}", pr.source_commit):
                raise ValueError("invalid source commit: " + pr.github_pr_url)
            if not re.fullmatch(r"[0-9a-fA-F]{40}", pr.target_commit):
                raise ValueError("invalid target commit: " + pr.github_pr_url)
            by_repository.setdefault(pr.repository, []).append(pr)
    return by_repository


def repository_path(repository: str) -> Path:
    return REPOSITORY_ROOT / (repository.replace("/", "__") + ".git")


def pull_request_number(pr: PullRequest) -> str:
    match = re.search(r"/pull/(\d+)$", pr.github_pr_url)
    if not match:
        raise ValueError("invalid pull request URL: " + pr.github_pr_url)
    return match.group(1)


def commit_ref(pr: PullRequest, side: str) -> str:
    number = pull_request_number(pr)
    return "refs/codex-cache/" + pr.split + "/pr-" + number + "/" + side


def initialize_bare_repository(repository: str) -> Path:
    path = repository_path(repository)
    path.parent.mkdir(parents=True, exist_ok=True)
    if not path.exists():
        created = run_git(None, ["init", "--bare", "--quiet", str(path)], timeout=60)
        if created.returncode:
            raise RuntimeError((created.stderr or created.stdout).strip())

    if git_output(path, ["rev-parse", "--is-bare-repository"]) != "true":
        raise RuntimeError("cache path is not a bare repository: " + str(path))

    remote = "https://github.com/" + repository + ".git"
    try:
        current_remote = git_output(path, ["remote", "get-url", "origin"])
    except RuntimeError:
        result = run_git(path, ["remote", "add", "origin", remote], timeout=60)
        if result.returncode:
            raise RuntimeError((result.stderr or result.stdout).strip())
        current_remote = remote
    if current_remote.rstrip("/") != remote.rstrip("/"):
        raise RuntimeError("origin mismatch for " + repository + ": " + current_remote)

    for key in ("remote.origin.promisor", "remote.origin.partialclonefilter", "extensions.partialClone"):
        try_git(path, ["config", "--unset-all", key], timeout=30)
    return path


def commit_present(path: Path, commit: str) -> bool:
    return try_git(path, ["cat-file", "-e", commit + "^{commit}"], timeout=60).returncode == 0


def missing_objects(path: Path, commit: str) -> list[str]:
    result = try_git(
        path,
        ["rev-list", "--objects", "--missing=print", commit],
        timeout=30 * 60,
    )
    if result.returncode:
        return ["verification-error:" + (result.stderr or result.stdout).strip()[:300]]
    return [line[1:] for line in result.stdout.splitlines() if line.startswith("?")]


def tree_for(path: Path, commit: str) -> str | None:
    result = try_git(path, ["rev-parse", commit + "^{tree}"], timeout=60)
    return result.stdout.strip() if result.returncode == 0 else None


def update_cache_ref(path: Path, ref: CommitRef) -> None:
    result = run_git(path, ["update-ref", ref.ref, ref.commit], timeout=60)
    if result.returncode:
        raise RuntimeError((result.stderr or result.stdout).strip())


def fetch_with_retry(path: Path, args: list[str], timeout: int = GIT_TIMEOUT_SECONDS) -> subprocess.CompletedProcess[str]:
    last_result: subprocess.CompletedProcess[str] | None = None
    for attempt in range(3):
        last_result = try_git(path, args, timeout)
        if last_result.returncode == 0:
            return last_result
        details = (last_result.stderr or last_result.stdout).strip()
        if not TRANSIENT_GIT_ERROR.search(details) or attempt == 2:
            break
        time.sleep(2 ** attempt)
    assert last_result is not None
    return last_result


def fetch_pr_refs(path: Path, assignment: CommitRef) -> None:
    number = pull_request_number(assignment.pr)
    namespace = "refs/codex-cache/" + assignment.split + "/pr-" + number
    merge_ref = namespace + "/fallback-merge"
    head_ref = namespace + "/fallback-head"

    if not commit_present(path, assignment.commit):
        fetch_with_retry(
            path,
            [
                "fetch",
                "--no-tags",
                "--no-filter",
                "--depth=2",
                "origin",
                "+refs/pull/" + number + "/merge:" + merge_ref,
            ],
        )
    if not commit_present(path, assignment.commit):
        fetch_with_retry(
            path,
            [
                "fetch",
                "--no-tags",
                "--no-filter",
                "--depth=1",
                "origin",
                "+refs/pull/" + number + "/head:" + head_ref,
            ],
        )


def verify_repository(repository: str, prs: list[PullRequest]) -> tuple[Path, list[PullRequestResult]]:
    path = initialize_bare_repository(repository)
    assignments_by_commit: dict[str, list[CommitRef]] = {}
    for pr in prs:
        assignments_by_commit.setdefault(pr.source_commit, []).append(
            CommitRef(pr.split, pr, "source", pr.source_commit, commit_ref(pr, "source"))
        )
        assignments_by_commit.setdefault(pr.target_commit, []).append(
            CommitRef(pr.split, pr, "target", pr.target_commit, commit_ref(pr, "target"))
        )

    commit_status: dict[str, tuple[bool, list[str]]] = {}
    for commit in assignments_by_commit:
        if commit_present(path, commit):
            missing = missing_objects(path, commit)
            commit_status[commit] = (not missing, missing)
        else:
            commit_status[commit] = (False, ["commit-unavailable"])

    pending = [commit for commit, (complete, _) in commit_status.items() if not complete]
    if pending:
        refspecs = []
        for commit in pending:
            assignment = assignments_by_commit[commit][0]
            refspecs.append("+" + commit + ":" + assignment.ref)
        result = fetch_with_retry(
            path,
            [
                "fetch",
                "--no-tags",
                "--no-filter",
                "--depth=1",
                "origin",
                *refspecs,
            ],
        )
        if result.returncode:
            details = (result.stderr or result.stdout).strip().splitlines()
            print("WARN " + repository + " batch fetch: " + (details[-1] if details else "failed"), flush=True)

    for commit in pending:
        if commit_present(path, commit):
            missing = missing_objects(path, commit)
            if not missing:
                commit_status[commit] = (True, [])
                continue

        assignment = assignments_by_commit[commit][0]
        fetch_pr_refs(path, assignment)
        if commit_present(path, commit):
            missing = missing_objects(path, commit)
            if not missing:
                commit_status[commit] = (True, [])
                continue
            commit_status[commit] = (False, missing)
            # A no-filter refetch repairs interrupted packs without relying on lazy fetch.
            refspec = "+" + commit + ":" + assignment.ref
            repaired = fetch_with_retry(
                path,
                ["fetch", "--refetch", "--no-tags", "--no-filter", "--depth=1", "origin", refspec],
            )
            if repaired.returncode == 0:
                missing = missing_objects(path, commit)
                commit_status[commit] = (not missing, missing)
        else:
            single = fetch_with_retry(
                path,
                [
                    "fetch",
                    "--no-tags",
                    "--no-filter",
                    "--depth=1",
                    "origin",
                    "+" + commit + ":" + assignment.ref,
                ],
            )
            if single.returncode == 0 and commit_present(path, commit):
                missing = missing_objects(path, commit)
                commit_status[commit] = (not missing, missing)

    for commit, assignments in assignments_by_commit.items():
        complete, _ = commit_status[commit]
        if complete:
            for assignment in assignments:
                update_cache_ref(path, assignment)

    results: list[PullRequestResult] = []
    for pr in prs:
        source_ok, source_missing = commit_status[pr.source_commit]
        target_ok, target_missing = commit_status[pr.target_commit]
        errors: list[str] = []
        if not source_ok:
            errors.extend("source:" + item for item in source_missing)
        if not target_ok:
            errors.extend("target:" + item for item in target_missing)
        source_tree = tree_for(path, pr.source_commit) if source_ok else None
        target_tree = tree_for(path, pr.target_commit) if target_ok else None
        if source_ok and target_ok:
            diff = try_git(
                path,
                [
                    "diff",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--no-renames",
                    "--quiet",
                    pr.source_commit,
                    pr.target_commit,
                    "--",
                ],
                timeout=30 * 60,
            )
            if diff.returncode > 1:
                errors.append("diff:" + (diff.stderr or diff.stdout).strip()[:300])
        results.append(
            PullRequestResult(
                pr=pr,
                source_tree=source_tree,
                target_tree=target_tree,
                complete=not errors and source_tree is not None and target_tree is not None,
                missing_objects=errors,
                error="; ".join(errors) if errors else None,
            )
        )
    return path, results


def directory_size(path: Path) -> int:
    total = 0
    for current, _, files in os.walk(path):
        for filename in files:
            try:
                total += (Path(current) / filename).stat().st_size
            except OSError:
                continue
    return total


def write_split_manifest(
    split: str,
    repositories: dict[str, tuple[Path, list[PullRequestResult]]],
) -> dict[str, Any]:
    records: list[dict[str, Any]] = []
    for repository, (path, results) in sorted(repositories.items()):
        for result in results:
            if result.pr.split != split:
                continue
            records.append(
                {
                    "githubPrUrl": result.pr.github_pr_url,
                    "repository": repository,
                    "sourceCommit": result.pr.source_commit,
                    "targetCommit": result.pr.target_commit,
                    "sourceTree": result.source_tree,
                    "targetTree": result.target_tree,
                    "complete": result.complete,
                    "missingObjects": result.missing_objects,
                    "error": result.error,
                }
            )

    complete_count = sum(record["complete"] for record in records)
    manifest: dict[str, Any] = {
        "format": "aacr-code-cache-v1",
        "split": split,
        "status": "complete" if complete_count == len(records) else "incomplete",
        "pullRequestCount": len(records),
        "completePullRequestCount": complete_count,
        "repositoryCache": "repositories",
        "repositories": [],
        "pullRequests": records,
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    for repository, (path, results) in sorted(repositories.items()):
        if not any(result.pr.split == split for result in results):
            continue
        manifest["repositories"].append(
            {
                "repository": repository,
                "path": path.relative_to(CACHE_ROOT).as_posix(),
                "bytes": directory_size(path) if path.exists() else 0,
            }
        )
    payload = json.dumps(manifest, ensure_ascii=False, indent=2) + "\n"
    digest = hashlib.sha256(payload.encode("utf-8")).hexdigest()
    manifest["manifestSha256"] = digest
    MANIFEST_ROOT.mkdir(parents=True, exist_ok=True)
    target = MANIFEST_ROOT / (split + ".json")
    temporary = target.with_suffix(".json.tmp")
    temporary.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temporary.replace(target)
    return manifest


def main() -> int:
    args = parse_args()
    selected_splits = SPLITS if args.split == "all" else (args.split,)
    by_repository = load_pull_requests(selected_splits)
    total_prs = sum(len(items) for items in by_repository.values())
    total_commits = sum(
        len({commit for pr in items for commit in (pr.source_commit, pr.target_commit)})
        for items in by_repository.values()
    )
    REPOSITORY_ROOT.mkdir(parents=True, exist_ok=True)
    print(
        "Caching "
        + str(total_prs)
        + " PRs across "
        + str(len(by_repository))
        + " bare repositories; up to "
        + str(total_commits)
        + " unique commits; selected splits="
        + ",".join(selected_splits),
        flush=True,
    )

    repository_results: dict[str, tuple[Path, list[PullRequestResult]]] = {}
    failures: list[str] = []
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        futures = {
            pool.submit(verify_repository, repository, prs): repository
            for repository, prs in sorted(by_repository.items())
        }
        for future in as_completed(futures):
            repository = futures[future]
            try:
                path, results = future.result()
            except Exception as error:
                failures.append(repository + ": " + str(error))
                print("FAIL " + repository + ": " + str(error), flush=True)
                path = repository_path(repository)
                results = [
                    PullRequestResult(
                        pr=pr,
                        source_tree=None,
                        target_tree=None,
                        complete=False,
                        missing_objects=["repository-error:" + str(error)],
                        error=str(error),
                    )
                    for pr in by_repository[repository]
                ]
                repository_results[repository] = (path, results)
                continue
            repository_results[repository] = (path, results)
            complete = sum(result.complete for result in results)
            print(
                ("OK " if complete == len(results) else "INCOMPLETE ")
                + repository
                + ": "
                + str(complete)
                + "/"
                + str(len(results))
                + " PRs have complete trees",
                flush=True,
            )

    manifests = []
    for split in selected_splits:
        manifest = write_split_manifest(split, repository_results)
        manifests.append(manifest)
        print(
            "MANIFEST "
            + split
            + ": "
            + str(manifest["completePullRequestCount"])
            + "/"
            + str(manifest["pullRequestCount"])
            + " PRs; status="
            + manifest["status"],
            flush=True,
        )

    incomplete = [manifest for manifest in manifests if manifest["status"] != "complete"]
    for failure in failures:
        print("ERROR " + failure, flush=True)
    return 1 if failures or incomplete else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("Interrupted; cached Git objects and refs are preserved.", file=sys.stderr)
        sys.exit(130)
