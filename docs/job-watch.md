# Job failure issues

`job-watch` runs at minute 50 hourly (UTC) and can be dispatched manually on main.
It uses only its workflow token and the trusted blog runner. One concurrency
group serializes all scans, including manual runs.

The watcher discovers terminal Jobs by CronJob ownership, not a name prefix.
It reports `daily`, `digest` and `backup` failures completed in the last three
hours. For the worker Jobs (`daily`, `digest`), it reads only the last JSON line
from the final attempt's main container (named after the CronJob); a missing result on a completed Job is `missing-result`, while a
failed Job without a result uses its Kubernetes condition reason. Backup uses
the Job condition, never its logs. Running jobs and individual failed retry
pods of an ultimately successful Job do not cause issues.

The daily Job stops retrying when the worker exits `42` after recording a
permanent failure. A `job-already-failed` result also stops retries; the watcher
ignores that replay for both issue creation and recovery. Other failed results
become `<kind>:<code>`. For `worker-operational-failure`, check the worker's
stderr for the redacted diagnostic immediately before the JSON outcome.
A successful skipped daily run
only reports rejection codes beginning `http-`, `invalid-external-data`, or
`stale-source`. Other rejection codes are normal editorial decisions, including
`article-too-short` and `no-new-source-revisions`. Adding another operational
skip class requires changing `isBug` and its table test.

The hidden fingerprint in an issue body is its identity. All labeled issues
are paginated across open and closed states, without search-index dependence.
An open issue is reused; a closed issue is reopened. Each occurrence records a
Job name and UTC timestamp in a hidden comment, with one initial occurrence in
the body. Repeated reads of a Job do nothing. The visible count is rebuilt
from these records, so a successful comment followed by a failed body update
does not duplicate the comment next time. KST time, code, rejected keywords
and a bounded reproduction command are included; raw logs and environment
values are never published.

Daily issues close after six later successful daily outcomes without that
fingerprint; digest issues, which run once a day, close after one later
successful digest run. Successful skips count unless they repeat the same bug.
The CronJob retains six successful Jobs so the evidence survives between scans.
Backup issues close after 24 hours without recurrence. Retained older Jobs
are read for recovery evidence but do not create new failure reports.
An unavailable API or logs request fails the watcher rather than treating
missing evidence as recovery.

The runner account `blog/runner` needs Role `job-watch` in namespace `blog`:
get/list Jobs and pods, plus get pods/log. The Role and binding live in
`deploy/k3s/rbac.yaml`. This Role grants no workload writes or Secret reads;
Terraform's runner grants are separate.
After merge, the normal Argo CD runtime sync installs this grant and the
retention change. No operator secret is needed for the watcher.
