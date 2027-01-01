const os = require('os');
const path = require('path');
const { normalizeCoverageFiles } = require('./lcov');
const { parseLcovSummary, parseLcovList, formatSummaryTable, formatFilesTable, formatLegend, parseThresholds, DEFAULT_THRESHOLDS } = require('./format');

const events = ['pull_request', 'pull_request_target'];

let core;
let exec;
let github;
let glob;

async function globFiles(pattern) {
  const patterns = pattern.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
  const includes = patterns.filter(value => !value.startsWith('!')).map(value => path.resolve(value));
  const ignores = patterns.filter(value => value.startsWith('!')).map(value => path.resolve(value.slice(1)));

  return await glob.glob(includes, {
    absolute: true,
    nodir: true,
    ignore: ignores,
  });
}

async function run() {
  try {
    core = await import('@actions/core');
    exec = await import('@actions/exec');
    github = await import('@actions/github');
    glob = await import('glob');
    const { default: lcovTotal } = await import('lcov-total/src/index.js');

    const tmpPath = path.resolve(os.tmpdir(), github.context.action);
    const coverageFilesPattern = core.getInput('coverage-files');
    const coverageFiles = await globFiles(coverageFilesPattern);
    const titlePrefix = core.getInput('title-prefix');
    const additionalMessage = core.getInput('additional-message');
    const updateComment = core.getInput('update-comment') === 'true';
    const normalizedCoverage = await normalizeCoverageFiles(coverageFiles, tmpPath);

    if (normalizedCoverage.fixedLines > 0) {
      for (const file of normalizedCoverage.files) {
        core.info(`Added missing LCOV line coverage for ${file.fixedLines} branch-only line(s) in ${file.coverageFile}.`);
      }
    }

    const artifact = await genhtml(normalizedCoverage.coverageFiles, tmpPath);

    // Keep coverage outputs based on the original tracefiles.
    const coverageFile = await mergeCoverages(coverageFiles, tmpPath);
    const totalCoverage = lcovTotal(coverageFile);
    const minimumCoverage = core.getInput('minimum-coverage');
    const gitHubToken = core.getInput('github-token').trim();
    const errorMessage = `The code coverage is too low: ${totalCoverage}. Expected at least ${minimumCoverage}.`;
    const isMinimumCoverageReached = totalCoverage >= minimumCoverage;

    const hasGithubToken = gitHubToken !== '';
    const isPR = events.includes(github.context.eventName);

    if (hasGithubToken && isPR) {
      const octokit = await github.getOctokit(gitHubToken);
      const summary = await summarize(coverageFile);
      const details = await detail(coverageFile, octokit);
      
      let thresholds;

      try {
        thresholds = parseThresholds(core.getInput('thresholds'));
      } catch (error) {
        core.warning(`${error.message} Falling back to the default thresholds.`);
        thresholds = DEFAULT_THRESHOLDS;
      }

      const summaryTable = formatSummaryTable(parseLcovSummary(summary), thresholds);
      const filesTable = formatFilesTable(parseLcovList(details), thresholds);
      const sha = github.context.payload.pull_request.head.sha;
      const shaShort = sha.substr(0, 7);
      const commentHeaderPrefix = `### ${titlePrefix ? `${titlePrefix} ` : ''}[LCOV](https://github.com/marketplace/actions/report-lcov) of commit`;
      let body = `${commentHeaderPrefix} [<code>${shaShort}</code>](${github.context.payload.pull_request.number}/commits/${sha}) during [${github.context.workflow} #${github.context.runNumber}](../actions/runs/${github.context.runId})\n\n${summaryTable}\n\n${filesTable}\n\n${formatLegend(thresholds)}${additionalMessage ? `\n${additionalMessage}` : ''}`;

      if (!isMinimumCoverageReached) {
        body += `\n:no_entry: ${errorMessage}`;
      }

      if (artifact) {
        body += `\n[Full coverage report](../actions/runs/${github.context.runId}/artifacts/${artifact.id})`;

        core.setOutput('artifact-id', artifact.id);
      }

      updateComment ? await upsertComment(body, commentHeaderPrefix, octokit) : await createComment(body, octokit);
    } else if (!hasGithubToken) {
      core.info("github-token received is empty. Skipping writing a comment in the PR.");
      core.info("Note: This could happen even if github-token was provided in workflow file. It could be because your github token does not have permissions for commenting in target repo.")
    } else if (!isPR) {
      core.info("The event is not a pull request. Skipping writing a comment.");
      core.info("The event type is: " + github.context.eventName);
    }

    core.setOutput("total-coverage", totalCoverage);

    if (!isMinimumCoverageReached) {
      throw Error(errorMessage);
    }
  } catch (error) {
    if (core && typeof core.setFailed === 'function') {
      core.setFailed(error.message);
      return;
    }

    throw error;
  }
}

async function createComment(body, octokit) {
  core.debug("Creating a comment in the PR.")

  await octokit.rest.issues.createComment({
    repo: github.context.repo.repo,
    owner: github.context.repo.owner,
    issue_number: github.context.payload.pull_request.number,
    body,
  });
}

async function upsertComment(body, commentHeaderPrefix, octokit) {
  const issueComments = await octokit.rest.issues.listComments({
    repo: github.context.repo.repo,
    owner: github.context.repo.owner,
    issue_number: github.context.payload.pull_request.number,
  });

  const existingComment = issueComments.data.find(comment =>
    comment.body.includes(commentHeaderPrefix),
  );

  if (existingComment) {
    core.debug(`Updating comment, id: ${existingComment.id}.`);

    await octokit.rest.issues.updateComment({
      repo: github.context.repo.repo,
      owner: github.context.repo.owner,
      comment_id: existingComment.id,
      body,
    });
  } else {
    core.debug(`Comment does not exist, a new comment will be created.`);

    await createComment(body, octokit);
  }
}

async function genhtml(coverageFiles, tmpPath) {
  const workingDirectory = core.getInput('working-directory').trim() || './';
  const artifactName = core.getInput('artifact-name').trim();
  const artifactPath = path.resolve(tmpPath, 'html').trim();
  const args = [...coverageFiles, '--rc', 'branch_coverage=1'];

  const ignoreErrors = core.getInput('genhtml-ignore-errors', { required: false }).trim();

  if (ignoreErrors != '') {
    args.push('--ignore-errors');
    args.push(ignoreErrors);
  }

  args.push('--output-directory');
  args.push(artifactPath);

  await exec.exec('genhtml', args, { cwd: workingDirectory });

  if (artifactName !== '') {
    const artifact = new (await import('@actions/artifact')).DefaultArtifactClient();
    const htmlFiles = await globFiles(`${artifactPath}/**/**.*`);

    core.info(`Uploading artifacts.`);

    return await artifact
      .uploadArtifact(
        artifactName,
        htmlFiles,
        artifactPath,
      );
  } else {
    core.info("Skip uploading artifacts");
  }
}

async function mergeCoverages(coverageFiles, tmpPath) {
  // This is broken for some reason:
  //const mergedCoverageFile = path.resolve(tmpPath, 'lcov.info');
  const mergedCoverageFile = tmpPath + '/lcov.info';
  const args = [];

  for (const coverageFile of coverageFiles) {
    args.push('--add-tracefile');
    args.push(coverageFile);
  }

  args.push('--output-file');
  args.push(mergedCoverageFile);

  const ignoreErrors = core.getInput('genhtml-ignore-errors', { required: false }).trim();

  if (ignoreErrors != '') {
    args.push('--ignore-errors');
    args.push(ignoreErrors);
  }

  await exec.exec('lcov', [...args, '--rc', 'branch_coverage=1']);

  return mergedCoverageFile;
}

async function summarize(coverageFile) {
  let output = '';

  const options = {};
  options.listeners = {
    stdout: (data) => {
      output += data.toString();
    },
    stderr: (data) => {
      output += data.toString();
    }
  };

  const args = [
    '--summary',
    coverageFile,
    '--rc',
    'branch_coverage=1'
  ];

  const ignoreErrors = core.getInput('genhtml-ignore-errors', { required: false }).trim();

  if (ignoreErrors !== '') {
    args.push('--ignore-errors');
    args.push(ignoreErrors);
  }

  await exec.exec('lcov', args, options);

  const lines = output
    .trim()
    .split(/\r?\n/)

  lines.shift(); // Removes "Reading tracefile..."

  return lines.join('\n');
}

async function detail(coverageFile, octokit) {
  let output = '';

  const options = {};
  options.listeners = {
    stdout: (data) => {
      output += data.toString();
    },
    stderr: (data) => {
      output += data.toString();
    }
  };

  const args = [
    '--list',
    coverageFile,
    '--list-full-path',
    '--rc',
    'branch_coverage=1',
  ];

  const ignoreErrors = core.getInput('genhtml-ignore-errors', { required: false }).trim();

  if (ignoreErrors !== '') {
    args.push('--ignore-errors');
    args.push(ignoreErrors);
  }

  await exec.exec('lcov', args, options);

  let lines = output
    .trim()
    .split(/\r?\n/)

  lines.shift(); // Removes "Reading tracefile..."
  lines.pop(); // Removes "Total..."
  lines.pop(); // Removes "========"

  const listFilesOptions = octokit
    .rest.pulls.listFiles.endpoint.merge({
      owner: github.context.repo.owner,
      repo: github.context.repo.repo,
      pull_number: github.context.payload.pull_request.number,
    });
  const listFilesResponse = await octokit.paginate(listFilesOptions);
  const changedFiles = listFilesResponse.map(file => file.filename);

  lines = lines.filter((line, index) => {
    if (index <= 2) return true; // Include header

    for (const changedFile of changedFiles) {
      if (line.startsWith(changedFile)) return true;
    }

    return false;
  });

  if (lines.length === 3) { // Only the header remains
    return ' n/a';
  }

  return '\n  ' + lines.join('\n  ');
}

run();
