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

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const REPORT_DIR = join(REPO_ROOT, '.ci-reports');

function runCommand(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: options.timeout || 120000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...options.env },
    windowsHide: true,
  });
  if (result.error) {
    throw new Error(`${cmd} ${args.join(' ')} failed: ${result.error.message}`);
  }
  return {
    status: result.status ?? 1,
    stdout: String(result.stdout ?? '').trim(),
    stderr: String(result.stderr ?? '').trim(),
  };
}

function runGhApi(endpoint, repo) {
  const result = runCommand('gh', ['api', endpoint], { timeout: 60000, env: { ...process.env, GH_REPO: repo } });
  if (result.status !== 0) throw new Error(`gh api failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

function ensureReportDir() {
  if (!existsSync(REPORT_DIR)) {
    mkdirSync(REPORT_DIR, { recursive: true });
  }
}

function getWorkflowRuns(repo, workflow, branch = 'main', limit = 20) {
  return runGhApi(`/repos/${repo}/actions/runs?workflow=${workflow}&branch=${branch}&per_page=${limit}`, repo);
}

function getRunJobs(runId, repo) {
  return runGhApi(`/repos/${repo}/actions/runs/${runId}/jobs?per_page=100`, repo);
}

function getRunLogs(runId, repo) {
  const result = runCommand('gh', ['run', 'view', String(runId), '--repo', repo, '--log'], { timeout: 120000 });
  return result.stdout;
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
  const result = runCommand('gh', ['api', `/repos/${repo}/commits/${sha}`], {
    timeout: 30000,
    env: { ...process.env, GH_REPO: repo },
  });
  const commit = JSON.parse(result.stdout);

  // Get the push event if available
  const runResult = runCommand('gh', ['api', `/repos/${repo}/commits/${sha}/check-runs?per_page=100`], {
    timeout: 30000,
    env: { ...process.env, GH_REPO: repo },
  });
  const checks = JSON.parse(runResult.stdout);

  return {
    commit,
    checks: checks.check_runs || [],
  };
}

function getCommitRange(beforeSha, afterSha) {
  const result = runCommand('git', ['rev-list', '--reverse', `${beforeSha}..${afterSha}`]);
  if (result.status !== 0) return [];
  return result.stdout.split('\n').filter(Boolean);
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
  if (commit.parents.length > 1) {
    console.log('\nMerge commit detected. Getting all commits in merge...');
    const firstParent = commit.parents[0].sha;
    const secondParent = commit.parents[1].sha;

    const mergeCommits = getCommitRange(firstParent, commit.sha);
    console.log(`Commits in merge (${mergeCommits.length}):`);
    for (const c of mergeCommits) {
      const show = runCommand('git', ['show', '-s', '--format=%h %s', c]);
      console.log(`  ${show.stdout}`);
    }
    commitsInPush = mergeCommits;
  }

  return {
    headCommit: commit,
    commitsInPush,
  };
}

function runBisectForPush(pushInfo, repo, testScript) {
  console.log(`\n=== Starting bisect for push ===`);
  console.log(`Commits to test: ${pushInfo.commitsInPush.length}`);

  if (pushInfo.commitsInPush.length <= 1) {
    console.log('Only one commit in push, no bisect needed.');
    return { firstBadCommit: pushInfo.commitsInPush[0] };
  }

  // The known good commit is the parent of the first commit in the push
  const firstCommit = pushInfo.commitsInPush[0];
  const parentResult = runCommand('git', ['rev-parse', `${firstCommit}^`]);
  const knownGood = parentResult.stdout;
  const knownBad = pushInfo.commitsInPush[pushInfo.commitsInPush.length - 1];

  console.log(`Known good (before push): ${knownGood}`);
  console.log(`Known bad (push HEAD): ${knownBad}`);

  // Write bisect script
  const script = `#!/bin/bash
set -e
${testScript}
`;
  const scriptPath = join(REPORT_DIR, 'bisect-test.sh');
  writeFileSync(scriptPath, script);
  runCommand('chmod', ['+x', scriptPath]);

  // Run bisect
  runCommand('git', ['bisect', 'start']);
  runCommand('git', ['bisect', 'bad', knownBad]);
  runCommand('git', ['bisect', 'good', knownGood]);

  const result = runCommand('git', ['bisect', 'run', scriptPath], { timeout: 3600000 });
  console.log(result.stdout);

  runCommand('git', ['bisect', 'reset']);

  if (result.stdout.includes('is the first bad commit')) {
    const match = result.stdout.match(/([a-f0-9]{40}) is the first bad commit/);
    if (match) {
      return { firstBadCommit: match[1], bisectOutput: result.stdout };
    }
  }

  return { error: 'Bisect did not complete successfully', bisectOutput: result.stdout };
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
          if (cmdArgs[i] === '--run-id') runId = cmdArgs[++i];
          else if (cmdArgs[i] === '--repo') repo = cmdArgs[++i];
          else if (cmdArgs[i] === '--test-script') testScript = cmdArgs[++i];
        }
        if (!runId || !repo) throw new Error('--run-id and --repo are required');

        const runAnalysis = analyzeRun(runId, repo);
        const pushAnalysis = analyzePush(runAnalysis.run.head_sha, repo);

        let bisectResult = null;
        if (pushAnalysis.commitsInPush.length > 1) {
          console.log('\nMultiple commits in push. Running bisect...');
          bisectResult = runBisectForPush(pushAnalysis, repo, testScript);
        } else {
          bisectResult = { firstBadCommit: pushAnalysis.commitsInPush[0] };
        }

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
          if (cmdArgs[i] === '--sha') sha = cmdArgs[++i];
          else if (cmdArgs[i] === '--repo') repo = cmdArgs[++i];
          else if (cmdArgs[i] === '--test-script') testScript = cmdArgs[++i];
        }
        if (!sha || !repo) throw new Error('--sha and --repo are required');

        const pushAnalysis = analyzePush(sha, repo);

        let bisectResult = null;
        if (pushAnalysis.commitsInPush.length > 1) {
          console.log('\nMultiple commits in push. Running bisect...');
          bisectResult = runBisectForPush(pushAnalysis, repo, testScript);
        } else {
          bisectResult = { firstBadCommit: pushAnalysis.commitsInPush[0] };
        }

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

main();
