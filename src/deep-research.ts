import FirecrawlApp, { SearchResponse } from '@mendable/firecrawl-js';
import { generateObject } from 'ai';
import { compact } from 'lodash-es';
import pLimit from 'p-limit';
import { z } from 'zod';

import { getModel, trimPrompt } from './ai/providers';
import { systemPrompt } from './prompt';

function log(...args: any[]) {
  console.log(...args);
}

export type ResearchProgress = {
  currentDepth: number;
  totalDepth: number;
  currentBreadth: number;
  totalBreadth: number;
  currentQuery?: string;
  totalQueries: number;
  completedQueries: number;
};

// A learning with the source URLs that support it, so reports can cite
// claims instead of appending an unattributed URL list.
export type Learning = {
  text: string;
  sourceUrls: string[];
};

type ResearchResult = {
  // Plain-text learnings, kept for backward compatibility.
  learnings: string[];
  citedLearnings: Learning[];
  visitedUrls: string[];
};

// Dedupe by text, merging source URLs of duplicates.
function mergeLearnings(lists: Learning[][]): Learning[] {
  const byText = new Map<string, Learning>();
  for (const list of lists) {
    for (const learning of list) {
      const existing = byText.get(learning.text);
      if (existing) {
        existing.sourceUrls = [
          ...new Set([...existing.sourceUrls, ...learning.sourceUrls]),
        ];
      } else {
        byText.set(learning.text, {
          text: learning.text,
          sourceUrls: [...new Set(learning.sourceUrls)],
        });
      }
    }
  }
  return [...byText.values()];
}

// increase this if you have higher API rate limits
const ConcurrencyLimit = Number(process.env.FIRECRAWL_CONCURRENCY) || 2;

// Initialize Firecrawl with optional API key and optional base url

const firecrawl = new FirecrawlApp({
  apiKey: process.env.FIRECRAWL_KEY ?? '',
  apiUrl: process.env.FIRECRAWL_BASE_URL,
});

// take en user query, return a list of SERP queries
async function generateSerpQueries({
  query,
  numQueries = 3,
  learnings,
}: {
  query: string;
  numQueries?: number;

  // optional, if provided, the research will continue from the last learning
  learnings?: string[];
}) {
  const res = await generateObject({
    model: getModel(),
    system: systemPrompt(),
    prompt: `Given the following prompt from the user, generate a list of SERP queries to research the topic. Return a maximum of ${numQueries} queries, but feel free to return less if the original prompt is clear. Make sure each query is unique and not similar to each other. Keep each query concise (under 12 words); search engines handle short natural queries better than long keyword lists: <prompt>${query}</prompt>\n\n${
      learnings
        ? `Here are some learnings from previous research, use them to generate more specific queries: ${learnings.join(
            '\n',
          )}`
        : ''
    }`,
    schema: z.object({
      queries: z
        .array(
          z.object({
            query: z.string().describe('The SERP query'),
            researchGoal: z
              .string()
              .describe(
                'First talk about the goal of the research that this query is meant to accomplish, then go deeper into how to advance the research once the results are found, mention additional research directions. Be as specific as possible, especially for additional research directions.',
              ),
          }),
        )
        .describe(`List of SERP queries, max of ${numQueries}`),
    }),
  });
  log(`Created ${res.object.queries.length} queries`, res.object.queries);

  return res.object.queries.slice(0, numQueries);
}

async function processSerpResult({
  query,
  result,
  numLearnings = 3,
  numFollowUpQuestions = 3,
}: {
  query: string;
  result: SearchResponse;
  numLearnings?: number;
  numFollowUpQuestions?: number;
}) {
  const contents = result.data
    .filter(item => item.markdown)
    .map(item => ({
      url: item.url ?? '',
      markdown: trimPrompt(item.markdown!, 25_000),
    }));
  log(`Ran ${query}, found ${contents.length} contents`);

  const res = await generateObject({
    model: getModel(),
    abortSignal: AbortSignal.timeout(60_000),
    system: systemPrompt(),
    prompt: trimPrompt(
      `Given the following contents from a SERP search for the query <query>${query}</query>, generate a list of learnings from the contents. Return a maximum of ${numLearnings} learnings, but feel free to return less if the contents are clear. Make sure each learning is unique and not similar to each other. The learnings should be concise and to the point, as detailed and information dense as possible. Make sure to include any entities like people, places, companies, products, things, etc in the learnings, as well as any exact metrics, numbers, or dates. The learnings will be used to research the topic further. For each learning, list in sourceUrls the exact url attribute(s) of the content(s) that support it; do not invent URLs.\n\n<contents>${contents
        .map(
          content =>
            `<content url="${content.url}">\n${content.markdown}\n</content>`,
        )
        .join('\n')}</contents>`,
    ),
    schema: z.object({
      learnings: z
        .array(
          z.object({
            text: z.string().describe('The learning'),
            sourceUrls: z
              .array(z.string())
              .describe(
                'Exact url attribute(s) of the content(s) supporting this learning',
              ),
          }),
        )
        .describe(`List of learnings, max of ${numLearnings}`),
      followUpQuestions: z
        .array(z.string())
        .describe(
          `List of follow-up questions to research the topic further, max of ${numFollowUpQuestions}`,
        ),
    }),
  });
  // Drop any source URL the model invented; keep only URLs actually
  // present in the search results.
  const knownUrls = new Set(contents.map(c => c.url));
  const learnings = res.object.learnings.map(learning => ({
    text: learning.text,
    sourceUrls: [...new Set(learning.sourceUrls.filter(u => knownUrls.has(u)))],
  }));
  const unattributed = learnings.filter(l => l.sourceUrls.length === 0).length;
  if (unattributed > 0) {
    log(`${unattributed} learnings had no valid source URL`);
  }
  log(`Created ${learnings.length} learnings`, learnings);

  return { learnings, followUpQuestions: res.object.followUpQuestions };
}

export async function writeFinalReport({
  prompt,
  learnings,
  visitedUrls,
}: {
  prompt: string;
  learnings: Array<string | Learning>;
  visitedUrls: string[];
}) {
  const cited: Learning[] = learnings.map(learning =>
    typeof learning === 'string'
      ? { text: learning, sourceUrls: [] }
      : learning,
  );
  // Numbered source list: visited URLs first, then any cited URL missing
  // from it, so every citation marker resolves.
  const sourceIndex = [...visitedUrls];
  for (const learning of cited) {
    for (const url of learning.sourceUrls) {
      if (!sourceIndex.includes(url)) sourceIndex.push(url);
    }
  }
  const cite = (learning: Learning) =>
    learning.sourceUrls
      .map(url => `[${sourceIndex.indexOf(url) + 1}]`)
      .join('');
  const learningsString = cited
    .map(
      learning =>
        `<learning>\n${learning.text} ${cite(learning)}\n</learning>`,
    )
    .join('\n');

  const res = await generateObject({
    model: getModel(),
    system: systemPrompt(),
    prompt: trimPrompt(
      `Given the following prompt from the user, write a final report on the topic using the learnings from research. Make it as as detailed as possible, aim for 3 or more pages, include ALL the learnings from research. Cite claims inline with the bracketed source numbers attached to each learning, e.g. [1] or [2][3]; only use numbers that appear in the learnings, and do not invent sources or citations:\n\n<prompt>${prompt}</prompt>\n\nHere are all the learnings from previous research:\n\n<learnings>\n${learningsString}\n</learnings>`,
    ),
    schema: z.object({
      reportMarkdown: z.string().describe('Final report on the topic in Markdown'),
    }),
  });

  // Append the numbered sources section the inline citations refer to
  const urlsSection = `\n\n## Sources\n\n${sourceIndex
    .map((url, i) => `${i + 1}. ${url}`)
    .join('\n')}`;
  return res.object.reportMarkdown + urlsSection;
}

export async function writeFinalAnswer({
  prompt,
  learnings,
}: {
  prompt: string;
  learnings: Array<string | Learning>;
}) {
  const learningsString = learnings
    .map(
      learning =>
        `<learning>\n${typeof learning === 'string' ? learning : learning.text}\n</learning>`,
    )
    .join('\n');

  const res = await generateObject({
    model: getModel(),
    system: systemPrompt(),
    prompt: trimPrompt(
      `Given the following prompt from the user, write a final answer on the topic using the learnings from research. Follow the format specified in the prompt. Do not yap or babble or include any other text than the answer besides the format specified in the prompt. Keep the answer as concise as possible - usually it should be just a few words or maximum a sentence. Try to follow the format specified in the prompt (for example, if the prompt is using Latex, the answer should be in Latex. If the prompt gives multiple answer choices, the answer should be one of the choices).\n\n<prompt>${prompt}</prompt>\n\nHere are all the learnings from research on the topic that you can use to help answer the prompt:\n\n<learnings>\n${learningsString}\n</learnings>`,
    ),
    schema: z.object({
      exactAnswer: z
        .string()
        .describe('The final answer, make it short and concise, just the answer, no other text'),
    }),
  });

  return res.object.exactAnswer;
}

export async function deepResearch({
  query,
  breadth,
  depth,
  learnings = [],
  citedLearnings,
  visitedUrls = [],
  onProgress,
  seenQueries = new Set<string>(),
}: {
  query: string;
  breadth: number;
  depth: number;
  learnings?: string[];
  citedLearnings?: Learning[];
  visitedUrls?: string[];
  onProgress?: (progress: ResearchProgress) => void;
  // Internal: normalized queries already searched in this run, shared
  // across recursion so duplicate queries are never searched twice.
  seenQueries?: Set<string>;
}): Promise<ResearchResult> {
  const progress: ResearchProgress = {
    currentDepth: depth,
    totalDepth: depth,
    currentBreadth: breadth,
    totalBreadth: breadth,
    totalQueries: 0,
    completedQueries: 0,
  };

  const bankedCited = mergeLearnings([
    citedLearnings ?? [],
    learnings.map(text => ({ text, sourceUrls: [] })),
  ]);

  const reportProgress = (update: Partial<ResearchProgress>) => {
    Object.assign(progress, update);
    onProgress?.(progress);
  };

  let generatedQueries;
  try {
    generatedQueries = await generateSerpQueries({
      query,
      learnings,
      numQueries: breadth,
    });
  } catch (e) {
    // A failure deep in the tree must not discard research already done;
    // only a failure with nothing banked yet is fatal.
    if (learnings.length > 0) {
      log(`Error generating queries, keeping ${learnings.length} learnings: `, e);
      return { learnings, citedLearnings: bankedCited, visitedUrls };
    }
    throw e;
  }

  const serpQueries = generatedQueries.filter(q => {
    const key = q.query.trim().toLowerCase().replace(/\s+/g, ' ');
    if (seenQueries.has(key)) {
      log(`Skipping duplicate query: ${q.query}`);
      return false;
    }
    seenQueries.add(key);
    return true;
  });

  reportProgress({
    totalQueries: serpQueries.length,
    currentQuery: serpQueries[0]?.query,
  });

  const limit = pLimit(ConcurrencyLimit);

  const results = await Promise.all(
    serpQueries.map(serpQuery =>
      limit(async () => {
        let collectedUrls: string[] = [];
        try {
          const result = await firecrawl.search(serpQuery.query, {
            timeout: 15000,
            limit: 5,
            scrapeOptions: { formats: ['markdown'] },
          });

          // Collect URLs from this search
          const newUrls = compact(result.data.map(item => item.url));
          collectedUrls = newUrls;
          const newBreadth = Math.ceil(breadth / 2);
          const newDepth = depth - 1;

          const newLearnings = await processSerpResult({
            query: serpQuery.query,
            result,
            numFollowUpQuestions: newBreadth,
          });
          const allLearnings = [
            ...learnings,
            ...newLearnings.learnings.map(l => l.text),
          ];
          const allCited = mergeLearnings([bankedCited, newLearnings.learnings]);
          const allUrls = [...visitedUrls, ...newUrls];

          if (newDepth > 0) {
            log(`Researching deeper, breadth: ${newBreadth}, depth: ${newDepth}`);

            reportProgress({
              currentDepth: newDepth,
              currentBreadth: newBreadth,
              completedQueries: progress.completedQueries + 1,
              currentQuery: serpQuery.query,
            });

            const nextQuery = `
            Previous research goal: ${serpQuery.researchGoal}
            Follow-up research directions: ${newLearnings.followUpQuestions.map(q => `\n${q}`).join('')}
          `.trim();

            return deepResearch({
              query: nextQuery,
              breadth: newBreadth,
              depth: newDepth,
              learnings: allLearnings,
              citedLearnings: allCited,
              visitedUrls: allUrls,
              onProgress,
              seenQueries,
            });
          } else {
            reportProgress({
              currentDepth: 0,
              completedQueries: progress.completedQueries + 1,
              currentQuery: serpQuery.query,
            });
            return {
              learnings: allLearnings,
              citedLearnings: allCited,
              visitedUrls: allUrls,
            };
          }
        } catch (e: any) {
          if (e.message && e.message.includes('Timeout')) {
            log(`Timeout error running query: ${serpQuery.query}: `, e);
          } else {
            log(`Error running query: ${serpQuery.query}: `, e);
          }
          // Preserve everything banked so far instead of discarding it.
          return {
            learnings,
            citedLearnings: bankedCited,
            visitedUrls: [...visitedUrls, ...collectedUrls],
          };
        }
      }),
    ),
  );

  return {
    learnings: [...new Set([...learnings, ...results.flatMap(r => r.learnings)])],
    citedLearnings: mergeLearnings([
      bankedCited,
      ...results.map(r => r.citedLearnings),
    ]),
    visitedUrls: [
      ...new Set([...visitedUrls, ...results.flatMap(r => r.visitedUrls)]),
    ],
  };
}
