import * as fs from 'fs/promises';
import * as readline from 'readline';

import { getModel } from './ai/providers';
import {
  deepResearch,
  writeFinalAnswer,
  writeFinalReport,
} from './deep-research';
import { generateFeedback } from './feedback';

// Helper function for consistent logging
function log(...args: any[]) {
  console.log(...args);
}

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

// Queue incoming lines instead of rl.question per prompt: with piped stdin
// all lines arrive at once and rl.question drops every line after the
// first, silently exiting 0 with no report. The queue serves interactive
// and piped input identically, and EOF before an answer is an error.
const lineQueue: string[] = [];
const lineWaiters: Array<(line: string | null) => void> = [];
let stdinClosed = false;
rl.on('line', line => {
  const waiter = lineWaiters.shift();
  if (waiter) waiter(line);
  else lineQueue.push(line);
});
rl.on('close', () => {
  stdinClosed = true;
  for (const waiter of lineWaiters.splice(0)) waiter(null);
});

async function askQuestion(query: string): Promise<string> {
  process.stdout.write(query);
  const line =
    lineQueue.shift() ??
    (stdinClosed
      ? null
      : await new Promise<string | null>(resolve => lineWaiters.push(resolve)));
  if (line === null) {
    throw new Error('Input ended before all questions were answered');
  }
  return line;
}

function clampInt(value: string, fallback: number, min: number, max: number) {
  const parsed = parseInt(value, 10);
  if (Number.isNaN(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

// run the agent
async function run() {
  console.log('Using model: ', getModel().modelId);

  // Get initial query
  const initialQuery = await askQuestion('What would you like to research? ');

  // Get breath and depth parameters
  const breadth = clampInt(
    await askQuestion('Enter research breadth (recommended 2-10, default 4): '),
    4,
    1,
    10,
  );
  const depth = clampInt(
    await askQuestion('Enter research depth (recommended 1-5, default 2): '),
    2,
    1,
    5,
  );
  const isReport =
    (await askQuestion(
      'Do you want to generate a long report or a specific answer? (report/answer, default report): ',
    )) !== 'answer';

  let combinedQuery = initialQuery;
  if (isReport) {
    log(`Creating research plan...`);

    // Generate follow-up questions
    const followUpQuestions = await generateFeedback({
      query: initialQuery,
    });

    log(
      '\nTo better understand your research needs, please answer these follow-up questions:',
    );

    // Collect answers to follow-up questions
    const answers: string[] = [];
    for (const question of followUpQuestions) {
      const answer = await askQuestion(`\n${question}\nYour answer: `);
      answers.push(answer);
    }

    // Combine all information for deep research
    combinedQuery = `
Initial Query: ${initialQuery}
Follow-up Questions and Answers:
${followUpQuestions.map((q: string, i: number) => `Q: ${q}\nA: ${answers[i]}`).join('\n')}
`;
  }

  log('\nStarting research...\n');

  const { learnings, citedLearnings, visitedUrls } = await deepResearch({
    query: combinedQuery,
    breadth,
    depth,
  });

  log(`\n\nLearnings:\n\n${learnings.join('\n')}`);
  log(`\n\nVisited URLs (${visitedUrls.length}):\n\n${visitedUrls.join('\n')}`);
  log('Writing final report...');

  if (isReport) {
    const report = await writeFinalReport({
      prompt: combinedQuery,
      learnings: citedLearnings,
      visitedUrls,
    });

    await fs.writeFile('report.md', report, 'utf-8');
    console.log(`\n\nFinal Report:\n\n${report}`);
    console.log('\nReport has been saved to report.md');
  } else {
    const answer = await writeFinalAnswer({
      prompt: combinedQuery,
      learnings: citedLearnings,
    });

    await fs.writeFile('answer.md', answer, 'utf-8');
    console.log(`\n\nFinal Answer:\n\n${answer}`);
    console.log('\nAnswer has been saved to answer.md');
  }

  rl.close();
}

run().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
