#!/usr/bin/env python3
"""Measure real execution job-minutes per PR CI run for lenaxia/LLMSafeSpaces.

A "PR CI run" = every workflow run for one pull_request head SHA. Execution
time per job = first step start -> last step end (job started_at includes
queue wait on a saturated account, so it is not used). Skipped jobs and
jobs under 3 s are ignored.

Usage: GITHUB_TOKEN=<token with actions:read> python3 job-sizing.py
"""
import collections
import datetime as dt
import json
import os
import statistics as st
import urllib.request

H = {"Authorization": "Bearer " + os.environ["GITHUB_TOKEN"],
     "Accept": "application/vnd.github+json", "User-Agent": "ci-sizing"}
B = "https://api.github.com/repos/lenaxia/LLMSafeSpaces"


def g(u):
    return json.load(urllib.request.urlopen(urllib.request.Request(B + u, headers=H), timeout=30))


def ts(t):
    return dt.datetime.fromisoformat(t.replace("Z", "+00:00"))


runs = []
for p in range(1, 6):
    r = g(f"/actions/runs?per_page=100&page={p}&event=pull_request&status=completed")
    runs += r["workflow_runs"]
    if len(r["workflow_runs"]) < 100:
        break
by_sha = collections.defaultdict(list)
for x in runs:
    by_sha[x["head_sha"]].append(x)
shas = [s for s, v in by_sha.items() if len(v) >= 8][:25]  # full CI fan-out only

per_run, per_job, by_label = [], collections.defaultdict(list), collections.Counter()
for s in shas:
    jobs, mins = 0, 0.0
    for run in by_sha[s]:
        for j in g(f"/actions/runs/{run['id']}/jobs?per_page=100")["jobs"]:
            steps = [x for x in j.get("steps") or [] if x.get("started_at") and x.get("completed_at")]
            if not steps or j.get("conclusion") == "skipped":
                continue
            d = (ts(steps[-1]["completed_at"]) - ts(steps[0]["started_at"])).total_seconds() / 60
            if d < 0.05:
                continue
            jobs += 1
            mins += d
            per_job[run["name"] + " / " + j["name"].split(" (")[0]].append(d)
            by_label[",".join(j["labels"])] += d
    per_run.append((jobs, mins))

J = [p[0] for p in per_run]
M = sorted(p[1] for p in per_run)
print(f"window {runs[-1]['created_at']} .. {runs[0]['created_at']}, full-CI SHAs sampled: {len(per_run)}")
print(f"jobs/run median {st.median(J)}, exec job-min/run median {st.median(M):.0f} "
      f"mean {st.mean(M):.0f} max {M[-1]:.0f}")
print("job-min/run by runner label:", {k: round(v / len(per_run), 1) for k, v in by_label.items()})
for k, v in sorted(per_job.items(), key=lambda kv: -sum(kv[1]))[:20]:
    print(f"  {k[:70]:70} n={len(v)} median={st.median(v):.1f} min/run={sum(v) / len(per_run):.1f}")
