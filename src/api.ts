import cors from 'cors';
import express, { Request, Response } from 'express';

import { deepResearch, writeFinalAnswer,writeFinalReport } from './deep-research';

const app = express();
const port = process.env.PORT || 3051;

// Middleware
// CORS: browsers may only call this API from localhost by default, plus any
// origins listed in CORS_ORIGIN (comma-separated, e.g.
// CORS_ORIGIN=https://app.example.com). Previously every origin was
// allowed, so any website could spend the owner's LLM/search quota from a
// visitor's browser. Non-browser clients (no Origin header) are unaffected.
const corsAllowlist = (process.env.CORS_ORIGIN ?? '')
  .split(',')
  .map(o => o.trim())
  .filter(Boolean);
app.use(
  cors({
    origin(origin, callback) {
      if (
        !origin ||
        corsAllowlist.includes(origin) ||
        /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
      ) {
        callback(null, true);
      } else {
        callback(null, false);
      }
    },
  }),
);
app.use(express.json());

// Optional API key auth: set API_KEY to require `x-api-key: <key>` (or
// `Authorization: Bearer <key>`) on every request. Unset = open, as before,
// so local use is unchanged; set it before exposing the server, since each
// request spends real LLM/search quota.
app.use((req: Request, res: Response, next) => {
  const apiKey = process.env.API_KEY;
  if (!apiKey) return next();
  const provided =
    req.header('x-api-key') ||
    req.header('authorization')?.replace(/^Bearer\s+/i, '');
  if (provided !== apiKey) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  return next();
});

// Validate request parameters. Breadth/depth multiply into search and LLM
// calls (breadth 10 / depth 5 is ~810 searches), so unbounded values are a
// cost hazard; limits match the CLI's recommended ranges.
function parseResearchParams(body: any):
  | { query: string; breadth: number; depth: number }
  | { error: string } {
  const { query, depth = 3, breadth = 3 } = body ?? {};
  if (typeof query !== 'string' || !query.trim()) {
    return { error: 'Query is required' };
  }
  if (!Number.isInteger(breadth) || breadth < 1 || breadth > 10) {
    return { error: 'Breadth must be an integer between 1 and 10' };
  }
  if (!Number.isInteger(depth) || depth < 1 || depth > 5) {
    return { error: 'Depth must be an integer between 1 and 5' };
  }
  return { query, breadth, depth };
}

// Helper function for consistent logging
function log(...args: any[]) {
  console.log(...args);
}

// API endpoint to run research
app.post('/api/research', async (req: Request, res: Response) => {
  try {
    const params = parseResearchParams(req.body);
    if ('error' in params) {
      return res.status(400).json({ error: params.error });
    }
    const { query, depth, breadth } = params;

    log('\nStarting research...\n');

    const { learnings, citedLearnings, visitedUrls } = await deepResearch({
      query,
      breadth,
      depth,
    });

    log(`\n\nLearnings:\n\n${learnings.join('\n')}`);
    log(
      `\n\nVisited URLs (${visitedUrls.length}):\n\n${visitedUrls.join('\n')}`,
    );

    const answer = await writeFinalAnswer({
      prompt: query,
      learnings: citedLearnings,
    });

    // Return the results
    return res.json({
      success: true,
      answer,
      learnings,
      citedLearnings,
      visitedUrls,
    });
  } catch (error: unknown) {
    console.error('Error in research API:', error);
    return res.status(500).json({
      error: 'An error occurred during research',
      message: error instanceof Error ? error.message : String(error),
    });
  }
});

// generate report API
app.post('/api/generate-report',async(req:Request,res:Response)=>{
  try{
    const params = parseResearchParams(req.body);
    if ('error' in params) {
      return res.status(400).json({ error: params.error });
    }
    const { query, depth, breadth } = params;
    log('\n Starting research...\n')
    const {learnings,citedLearnings,visitedUrls} = await deepResearch({
      query,
      breadth,
      depth
    });
    log(`\n\nLearnings:\n\n${learnings.join('\n')}`);
    log(
      `\n\nVisited URLs (${visitedUrls.length}):\n\n${visitedUrls.join('\n')}`,
    );
    const report = await writeFinalReport({
      prompt:query,
      learnings: citedLearnings,
      visitedUrls
    });

    // Was `return report`, which never sent a response and hung the request.
    return res.json({
      success: true,
      report,
      learnings,
      citedLearnings,
      visitedUrls,
    });

  }catch(error:unknown){
    console.error("Error in generate report API:",error)
    return res.status(500).json({
      error:'An error occurred during research',
      message:error instanceof Error? error.message: String(error),
    })
  }
})



// Start the server
app.listen(port, () => {
  console.log(`Deep Research API running on port ${port}`);
});

export default app;
