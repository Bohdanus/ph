#!/usr/bin/env node
/**
 * CI Issue Detection - Post-Push Analysis
 *
 * This script analyzes GitHub Actions CI failures to:
 * 1. Identify which commit in a multi-commit push introduced the failure
 * 2. Run targeted bisect between the commit before the push and the push HEAD
 * 3. Generate a detailed root cause analysis report
 *
 * Usage:
 *   node scripts/ci-issue-detect.mjs analyze --run-id <run-id> --repo <owner/repo>
 *   node scripts/ci-issue-detect.mjs analyze-push --sha <sha> --repo <owner/repo>
 *   node scripts/ci-issue-detect.mjs report <run-id>
 */

import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  chmodSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { join, resolve, dirname, relative, sep, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { isEntryPoint } from './lib/entrypoint.mjs';
import { assertBisectRange, buildBisectScript, parseFirstBadCommit, runCommand } from './ci-bisect.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const REPORT_DIR = join(REPO_ROOT, '.ci-reports');

export const GH_AUTH_HINT = 'gh is not authenticated: set GH_TOKEN (or GITHUB_TOKEN) or run `gh auth login`';

const GH_AUTH_FAILURE =
  /gh auth login|GH_TOKEN|GITHUB_TOKEN|not logged in|authentication required|requires authentication|bad credentials|HTTP 401/i;
const GH_TRANSIENT_FAILURE =
  /HTTP (?:5\d\d|429)|rate limit|timed? ?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|connection (?:reset|refused)|temporar|TLS handshake/i;

/** Block the thread for `ms`; the scripts are synchronous throughout, so a timer would not help. */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Call the GitHub REST API through `gh api` and return the parsed JSON.
 *
 * Transient failures (network errors, HTTP 5xx or 429, rate limits, timeouts) are retried up
 * to `attempts` times with doubling backoff. Authentication failures, a missing `gh`, an empty
 * response and unparseable output fail at once with a message that says what to do. `run` and
 * `sleep` are injectable so the policy can be tested without a network.
 */
export function runGhApi(
  endpoint,
  repo,
  { run = runCommand, sleep = sleepSync, attempts = 3, baseDelayMs = 1000, timeout = 60000 } = {}
) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let result;
    try {
      result = run('gh', ['api', endpoint], { timeout, env: { GH_REPO: repo } });
    } catch (error) {
      if (/ENOENT/.test(error.message)) {
        throw new Error('gh CLI not found on PATH; install it from https://cli.github.com and authenticate it');
      }
      lastError = new Error(`gh api ${endpoint} failed: ${error.message}`);
      if (attempt < attempts) sleep(baseDelayMs * 2 ** (attempt - 1));
      continue;
    }

    if (result.status !== 0) {
      const detail = `${result.stderr}\n${result.stdout}`;
      if (GH_AUTH_FAILURE.test(detail)) {
        throw new Error(`${GH_AUTH_HINT} (gh api ${endpoint}: ${result.stderr || result.stdout})`);
      }
      lastError = new Error(`gh api ${endpoint} failed (exit ${result.status}): ${result.stderr || result.stdout}`);
      if (!GH_TRANSIENT_FAILURE.test(detail)) throw lastError;
      if (attempt < attempts) sleep(baseDelayMs * 2 ** (attempt - 1));
      continue;
    }

    if (!result.stdout) {
      throw new Error(`gh api ${endpoint} returned no output; ${GH_AUTH_HINT}, or check the endpoint and repo`);
    }
    try {
      return JSON.parse(result.stdout);
    } catch {
      throw new Error(`gh api ${endpoint} returned output that is not JSON: ${result.stdout.slice(0, 200)}`);
    }
  }
  throw new Error(`${lastError.message} (gave up after ${attempts} attempts)`);
}

function ensureReportDir(dir = REPORT_DIR) {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

function getRunJobs(runId, repo) {
  return runGhApi(`/repos/${repo}/actions/runs/${runId}/jobs?per_page=100`, repo);
}

function analyzeRun(runId, repo) {
  console.log(`Analyzing run ${runId} in ${repo}...`);

  const run = runGhApi(`/repos/${repo}/actions/runs/${runId}`, repo);
  const jobs = getRunJobs(runId, repo);

  const failedJobs = jobs.jobs.filter((j) => j.conclusion === 'failure');
  const cancelledJobs = jobs.jobs.filter((j) => j.conclusion === 'cancelled');

  console.log(`Run: ${run.display_title} (${run.conclusion})`);
  console.log(`Head SHA: ${run.head_sha}`);
  console.log(`Event: ${run.event}`);
  console.log(`Jobs: ${jobs.jobs.length} total, ${failedJobs.length} failed, ${cancelledJobs.length} cancelled`);

  const failedJobDetails = [];
  for (const job of failedJobs) {
    console.log(`\n--- Failed Job: ${job.name} ---`);
    console.log(`  Started: ${job.started_at}`);
    console.log(`  Completed: ${job.completed_at}`);
    console.log(`  Conclusion: ${job.conclusion}`);

    // Get logs for failed steps
    const steps = job.steps || [];
    const failedSteps = steps.filter((s) => s.conclusion === 'failure');
    for (const step of failedSteps) {
      console.log(`  Failed Step: ${step.name} (${step.number})`);
    }

    failedJobDetails.push({
      name: job.name,
      id: job.id,
      started_at: job.started_at,
      completed_at: job.completed_at,
      steps: failedSteps.map((s) => ({ name: s.name, number: s.number, conclusion: s.conclusion })),
    });
  }

  return {
    run,
    jobs: jobs.jobs,
    failedJobs: failedJobDetails,
  };
}

function findPushCommits(repo, sha) {
  return { commit: runGhApi(`/repos/${repo}/commits/${sha}`, repo) };
}

/**
 * The commits `beforeSha..afterSha`, oldest first.
 *
 * Throws instead of returning an empty list when either end is not a commit in this
 * checkout (a shallow clone is the usual cause), when `beforeSha` is not an ancestor of
 * `afterSha`, or when the range holds nothing, so a bad range is never mistaken for a push
 * that simply had no commits.
 */
export function getCommitRange(beforeSha, afterSha, { cwd = REPO_ROOT } = {}) {
  const range = assertBisectRange(beforeSha, afterSha, { cwd });
  const result = runCommand('git', ['rev-list', '--reverse', `${range.good}..${range.bad}`], { cwd });
  if (result.status !== 0) {
    throw new Error(`git rev-list ${range.good}..${range.bad} failed (exit ${result.status}): ${result.stderr}`);
  }
  const commits = result.stdout.split('\n').filter(Boolean);
  if (commits.length === 0) throw new Error(`No commits between ${range.good} and ${range.bad}`);
  return commits;
}

function analyzePush(sha, repo) {
  console.log(`Analyzing push at ${sha} in ${repo}...`);

  // Get the commit
  const commitInfo = findPushCommits(repo, sha);
  const commit = commitInfo.commit;

  console.log(`Commit: ${commit.sha}`);
  console.log(`Message: ${commit.commit.message.split('\n')[0]}`);
  console.log(`Author: ${commit.commit.author.name} <${commit.commit.author.email}>`);
  console.log(`Date: ${commit.commit.author.date}`);
  console.log(`Parents: ${commit.parents.map((p) => p.sha).join(', ')}`);

  // If this is a merge commit, get all commits in the merge
  let commitsInPush = [commit.sha];
  let baseSha = null;
  let rangeError = null;
  if (commit.parents.length > 1) {
    console.log('\nMerge commit detected. Getting all commits in merge...');
    const firstParent = commit.parents[0].sha;
    baseSha = firstParent;

    try {
      const mergeCommits = getCommitRange(firstParent, commit.sha);
      console.log(`Commits in merge (${mergeCommits.length}):`);
      for (const c of mergeCommits) {
        const show = runCommand('git', ['show', '-s', '--format=%h %s', c]);
        console.log(`  ${show.stdout}`);
      }
      commitsInPush = mergeCommits;
    } catch (error) {
      rangeError = error.message;
      console.error(`Could not list the commits in the merge: ${rangeError}`);
    }
  }

  return {
    headCommit: commit,
    commitsInPush,
    baseSha,
    rangeError,
  };
}

function isPathWithin(parent, candidate) {
  const relativePath = relative(parent, candidate);
  return (
    relativePath === '' || (relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath))
  );
}

/**
 * Bisect one push. A completed run returns `{ firstBadCommit }` or a no-result `{ error }`;
 * range, setup, and runner failures throw so the caller can report their details.
 *
 * Run the automated bisect in a disposable clone. The caller's checkout may contain a
 * developer's active bisect or other work, so it is never reset or detached here. A killed
 * process can leave only an isolated temporary directory behind, not operation state in the
 * source worktree. Range problems (unknown commit, good not an ancestor of bad, empty range)
 * throw before a clone is created.
 */
export function runBisectForPush(
  pushInfo,
  repo,
  testScript,
  { cwd = REPO_ROOT, reportDir = REPORT_DIR, run = runCommand, bisectTimeoutMs = 3600000 } = {}
) {
  console.log(`\n=== Starting bisect for push ===`);
  console.log(`Commits to test: ${pushInfo.commitsInPush.length}`);

  if (pushInfo.commitsInPush.length <= 1) {
    console.log('Only one commit in push, no bisect needed.');
    return { firstBadCommit: pushInfo.commitsInPush[0] };
  }

  // The known good commit is the first parent of a merge, otherwise the parent of the oldest commit
  const firstCommit = pushInfo.commitsInPush[0];
  const knownGood = pushInfo.baseSha || `${firstCommit}^`;
  const knownBad = pushInfo.commitsInPush[pushInfo.commitsInPush.length - 1];
  const range = assertBisectRange(knownGood, knownBad, { cwd });

  console.log(`Known good (before push): ${range.good}`);
  console.log(`Known bad (push HEAD): ${range.bad}`);

  const sourceRoot = realpathSync(resolve(cwd));
  const tempParent = realpathSync(tmpdir());
  if (isPathWithin(sourceRoot, tempParent)) {
    throw new Error('Temporary CI bisect directory must be outside the source checkout; set TMPDIR elsewhere.');
  }
  ensureReportDir(reportDir);
  const sessionRoot = mkdtempSync(join(tempParent, 'ph-ci-bisect-'));
  const bisectRoot = join(sessionRoot, 'repo');
  const scriptPath = join(sessionRoot, 'bisect-test.sh');
  let bisectStarted = false;
  try {
    writeFileSync(scriptPath, buildBisectScript(testScript));
    chmodSync(scriptPath, 0o755);

    const clone = run('git', ['clone', '--no-checkout', sourceRoot, bisectRoot], { cwd: sourceRoot });
    if (clone.status !== 0) {
      throw new Error(`git clone for CI bisect failed (exit ${clone.status}): ${clone.stderr}`);
    }

    // Reuse already-installed tooling while keeping every Git operation in the clone.
    const sourceNodeModules = join(sourceRoot, 'node_modules');
    if (existsSync(sourceNodeModules)) {
      const linkPath = join(bisectRoot, 'node_modules');
      if (process.platform === 'win32') symlinkSync(sourceNodeModules, linkPath, 'junction');
      else symlinkSync(sourceNodeModules, linkPath);
    }

    const checkout = run('git', ['checkout', '--detach', range.bad], { cwd: bisectRoot });
    if (checkout.status !== 0) {
      throw new Error(`git checkout for CI bisect failed (exit ${checkout.status}): ${checkout.stderr}`);
    }

    const start = run('git', ['bisect', 'start'], { cwd: bisectRoot });
    if (start.status !== 0) {
      throw new Error(`git bisect start failed (exit ${start.status}): ${start.stderr}`);
    }
    bisectStarted = true;

    for (const args of [
      ['bisect', 'bad', range.bad],
      ['bisect', 'good', range.good],
    ]) {
      const step = run('git', args, { cwd: bisectRoot });
      if (step.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed (exit ${step.status}): ${step.stderr}`);
      }
    }

    const result = run('git', ['bisect', 'run', scriptPath], { cwd: bisectRoot, timeout: bisectTimeoutMs });
    console.log(result.stdout);

    const firstBadCommit = parseFirstBadCommit(result.stdout);
    if (firstBadCommit) return { firstBadCommit, bisectOutput: result.stdout };
    const why = result.status !== 0 ? ` (git bisect run exited ${result.status})` : '';
    return { error: `Bisect did not complete successfully${why}`, bisectOutput: result.stdout };
  } finally {
    if (bisectStarted) {
      try {
        const reset = run('git', ['bisect', 'reset'], { cwd: bisectRoot });
        if (reset.status !== 0) console.error(`Warning: temporary git bisect reset failed: ${reset.stderr}`);
      } catch (error) {
        console.error(`Warning: temporary git bisect reset failed: ${error.message}`);
      }
    }
    try {
      rmSync(sessionRoot, { recursive: true, force: true });
    } catch (error) {
      console.error(`Warning: could not remove temporary CI bisect checkout ${sessionRoot}: ${error.message}`);
    }
  }
}

/** Bisect a push, turning a failure into an `{ error }` result so the report is still written. */
function bisectOrError(pushAnalysis, repo, testScript) {
  if (pushAnalysis.rangeError) return { error: pushAnalysis.rangeError };
  if (pushAnalysis.commitsInPush.length <= 1) {
    return { firstBadCommit: pushAnalysis.commitsInPush[0] };
  }
  console.log('\nMultiple commits in push. Running bisect...');
  try {
    return runBisectForPush(pushAnalysis, repo, testScript);
  } catch (error) {
    console.error(`Bisect failed: ${error.message}`);
    return { error: error.message };
  }
}

function generateReport(analysis, outputPath) {
  const report = {
    generatedAt: new Date().toISOString(),
    analysis,
  };
  writeFileSync(outputPath, JSON.stringify(report, null, 2));
  console.log(`\nReport written to: ${outputPath}`);

  // Also generate markdown
  const mdPath = outputPath.replace('.json', '.md');
  let md = `# CI Issue Detection Report\n\n`;
  md += `Generated: ${report.generatedAt}\n\n`;

  if (analysis.run) {
    md += `## Run Analysis\n`;
    md += `- **Run ID**: ${analysis.run.id}\n`;
    md += `- **Title**: ${analysis.run.display_title}\n`;
    md += `- **Conclusion**: ${analysis.run.conclusion}\n`;
    md += `- **Head SHA**: ${analysis.run.head_sha}\n`;
    md += `- **Event**: ${analysis.run.event}\n`;
    md += `- **Created**: ${analysis.run.created_at}\n\n`;
  }

  if (analysis.push) {
    md += `## Push Analysis\n`;
    md += `- **Head Commit**: ${analysis.push.headCommit.sha}\n`;
    md += `- **Message**: ${analysis.push.headCommit.commit.message.split('\n')[0]}\n`;
    md += `- **Commits in Push**: ${analysis.push.commitsInPush.length}\n\n`;

    md += `### Commits in Push\n`;
    for (const sha of analysis.push.commitsInPush) {
      const show = runCommand('git', ['show', '-s', '--format=%h %s (%an, %ad)', sha]);
      md += `- ${show.stdout}\n`;
    }
    md += `\n`;
  }

  if (analysis.bisect) {
    md += `## Bisect Result\n`;
    if (analysis.bisect.firstBadCommit) {
      md += `- **First Bad Commit**: ${analysis.bisect.firstBadCommit}\n`;
      const show = runCommand('git', ['show', '-s', '--format=%h %s (%an, %ad)', analysis.bisect.firstBadCommit]);
      md += `- **Details**: ${show.stdout}\n`;
      md += `\n### Commit Diff\n`;
      const diff = runCommand('git', ['show', '--stat', analysis.bisect.firstBadCommit]);
      md += `\`\`\`\n${diff.stdout}\n\`\`\`\n`;
    } else if (analysis.bisect.error) {
      md += `- **Error**: ${analysis.bisect.error}\n`;
    }
  }

  if (analysis.failedJobs) {
    md += `## Failed Jobs\n`;
    for (const job of analysis.failedJobs) {
      md += `### ${job.name}\n`;
      md += `- **Job ID**: ${job.id}\n`;
      md += `- **Started**: ${job.started_at}\n`;
      md += `- **Completed**: ${job.completed_at}\n`;
      md += `- **Failed Steps**:\n`;
      for (const step of job.steps) {
        md += `  - Step ${step.number}: ${step.name} (${step.conclusion})\n`;
      }
      md += `\n`;
    }
  }

  writeFileSync(mdPath, md);
  console.log(`Markdown report written to: ${mdPath}`);

  return { jsonPath: outputPath, mdPath };
}

/** Identifiers become file names and API paths, so only their expected shape is accepted. */
export function assertSafeId(value, pattern, flag) {
  if (typeof value !== 'string' || !pattern.test(value))
    throw new Error(`${flag} has an unexpected format: ${String(value)}`);
}

/** Value following a flag; a missing value or another flag in its place is an error, not a silent shift. */
export function flagValue(args, index, flag) {
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${flag} requires a value`);
  return value;
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    console.log(`
CI Issue Detection - Post-Push CI Failure Analysis

Usage:
  node scripts/ci-issue-detect.mjs analyze --run-id <run-id> --repo <owner/repo> [--test-script "<script>"]
  node scripts/ci-issue-detect.mjs analyze-push --sha <sha> --repo <owner/repo> [--test-script "<script>"]
  node scripts/ci-issue-detect.mjs report <run-id>

Commands:
  analyze        Analyze a specific GitHub Actions run
  analyze-push   Analyze a push commit and run bisect
  report         Generate report for previously analyzed run

Options:
  --run-id <id>       GitHub Actions run ID
  --sha <sha>         Commit SHA to analyze
  --repo <owner/repo> Repository (e.g., Bohdanus/ph)
  --test-script <script>  Test command to run for bisect (default: "npm run test:e2e")

Examples:
  # Analyze a failed CI run
  node scripts/ci-issue-detect.mjs analyze --run-id 123456789 --repo Bohdanus/ph
  
  # Analyze a push and run bisect
  node scripts/ci-issue-detect.mjs analyze-push --sha abc123def456 --repo Bohdanus/ph --test-script "npm run test:e2e"
  
  # Generate report
  node scripts/ci-issue-detect.mjs report 123456789
`);
    process.exit(0);
  }

  const command = args[0];
  const cmdArgs = args.slice(1);

  ensureReportDir();

  try {
    switch (command) {
      case 'analyze': {
        let runId = null,
          repo = null,
          testScript = 'npm run test:e2e';
        for (let i = 0; i < cmdArgs.length; i++) {
          if (cmdArgs[i] === '--run-id') runId = flagValue(cmdArgs, i++, '--run-id');
          else if (cmdArgs[i] === '--repo') repo = flagValue(cmdArgs, i++, '--repo');
          else if (cmdArgs[i] === '--test-script') testScript = flagValue(cmdArgs, i++, '--test-script');
        }
        if (!runId || !repo) throw new Error('--run-id and --repo are required');
        assertSafeId(runId, /^\d{1,20}$/, '--run-id');

        const runAnalysis = analyzeRun(runId, repo);
        const pushAnalysis = analyzePush(runAnalysis.run.head_sha, repo);

        const bisectResult = bisectOrError(pushAnalysis, repo, testScript);

        const analysis = {
          run: runAnalysis.run,
          failedJobs: runAnalysis.failedJobs,
          push: pushAnalysis,
          bisect: bisectResult,
        };

        const reportPath = join(REPORT_DIR, `ci-analysis-${runId}.json`);
        generateReport(analysis, reportPath);
        break;
      }

      case 'analyze-push': {
        let sha = null,
          repo = null,
          testScript = 'npm run test:e2e';
        for (let i = 0; i < cmdArgs.length; i++) {
          if (cmdArgs[i] === '--sha') sha = flagValue(cmdArgs, i++, '--sha');
          else if (cmdArgs[i] === '--repo') repo = flagValue(cmdArgs, i++, '--repo');
          else if (cmdArgs[i] === '--test-script') testScript = flagValue(cmdArgs, i++, '--test-script');
        }
        if (!sha || !repo) throw new Error('--sha and --repo are required');
        assertSafeId(sha, /^[0-9a-f]{7,64}$/i, '--sha');

        const pushAnalysis = analyzePush(sha, repo);

        const bisectResult = bisectOrError(pushAnalysis, repo, testScript);

        const analysis = {
          push: pushAnalysis,
          bisect: bisectResult,
        };

        const reportPath = join(REPORT_DIR, `ci-push-analysis-${sha}.json`);
        generateReport(analysis, reportPath);
        break;
      }

      case 'report': {
        const runId = cmdArgs[0];
        if (!runId) throw new Error('Run ID required');
        assertSafeId(runId, /^\d{1,20}$/, 'run id');
        const reportPath = join(REPORT_DIR, `ci-analysis-${runId}.json`);
        if (!existsSync(reportPath)) throw new Error(`Report not found: ${reportPath}`);
        const report = JSON.parse(readFileSync(reportPath, 'utf8'));
        console.log(JSON.stringify(report, null, 2));
        break;
      }

      default:
        throw new Error(`Unknown command: ${command}`);
    }
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  }
}

if (isEntryPoint(import.meta.url)) main();
