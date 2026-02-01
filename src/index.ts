import { createAgent } from '@lucid-agents/core';
import { http } from '@lucid-agents/http';
import { createAgentApp } from '@lucid-agents/hono';
import { payments, paymentsFromEnv } from '@lucid-agents/payments';
import { analytics, getSummary, getAllTransactions, exportToCSV } from '@lucid-agents/analytics';
import { z } from 'zod';
import { readFileSync } from 'fs';

const ESPN_TENNIS_BASE = 'https://site.api.espn.com/apis/site/v2/sports/tennis';

const agent = await createAgent({
  name: 'tennis-live-agent',
  version: '1.0.0',
  description: 'Live tennis scores, player stats, and tournament data from ATP/WTA tours. Real-time match updates, rankings, and comprehensive tournament coverage.',
})
  .use(http())
  .use(payments({ config: paymentsFromEnv() }))
  .use(analytics())
  .build();

const { app, addEntrypoint } = await createAgentApp(agent);

// Helper: Fetch JSON from ESPN API
async function fetchESPN(path: string) {
  const url = `${ESPN_TENNIS_BASE}${path}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`ESPN API error: ${response.status}`);
  return response.json();
}

// Helper: Format match data
function formatMatch(comp: any) {
  const competitors = comp.competitors || [];
  return {
    id: comp.id,
    status: comp.status?.type?.description || 'Unknown',
    date: comp.date,
    venue: comp.venue?.fullName,
    court: comp.venue?.court,
    round: comp.round?.displayName,
    matchType: comp.type?.text,
    players: competitors.map((c: any) => ({
      name: c.athlete?.displayName || c.roster?.displayName,
      country: c.athlete?.flag?.alt,
      winner: c.winner || false,
      sets: c.linescores?.map((ls: any) => ({
        games: ls.value,
        tiebreak: ls.tiebreak,
        winner: ls.winner
      }))
    }))
  };
}

// === FREE ENDPOINT: Overview ===
addEntrypoint({
  key: 'overview',
  description: 'Free overview of current tennis activity - live matches, upcoming events',
  input: z.object({}),
  price: { amount: 0 },
  handler: async () => {
    const [atp, wta] = await Promise.all([
      fetchESPN('/atp/scoreboard'),
      fetchESPN('/wta/scoreboard')
    ]);
    
    const atpEvents = atp.events?.slice(0, 3) || [];
    const wtaEvents = wta.events?.slice(0, 3) || [];
    
    return {
      output: {
        fetchedAt: new Date().toISOString(),
        dataSource: 'ESPN Tennis API (live)',
        atp: {
          eventCount: atp.events?.length || 0,
          recentMatches: atpEvents.flatMap((e: any) => 
            e.groupings?.flatMap((g: any) => 
              g.competitions?.slice(0, 2).map(formatMatch)
            ) || []
          ).slice(0, 5)
        },
        wta: {
          eventCount: wta.events?.length || 0,
          recentMatches: wtaEvents.flatMap((e: any) => 
            e.groupings?.flatMap((g: any) => 
              g.competitions?.slice(0, 2).map(formatMatch)
            ) || []
          ).slice(0, 5)
        }
      }
    };
  },
});

// === PAID ENDPOINT 1 ($0.001): Live Scores ===
addEntrypoint({
  key: 'live-scores',
  description: 'Get current live tennis match scores for ATP or WTA',
  input: z.object({
    tour: z.enum(['atp', 'wta']).optional().default('atp')
  }),
  price: { amount: 1000 },
  handler: async (ctx) => {
    const data = await fetchESPN(`/${ctx.input.tour}/scoreboard`);
    
    const liveMatches = data.events?.flatMap((event: any) =>
      event.groupings?.flatMap((group: any) =>
        group.competitions?.filter((comp: any) => 
          comp.status?.type?.state === 'in' || comp.status?.type?.name === 'STATUS_IN_PROGRESS'
        ).map(formatMatch)
      ) || []
    ) || [];

    const scheduledMatches = data.events?.flatMap((event: any) =>
      event.groupings?.flatMap((group: any) =>
        group.competitions?.filter((comp: any) => 
          comp.status?.type?.state === 'pre'
        ).map(formatMatch)
      ) || []
    ).slice(0, 10) || [];

    return {
      output: {
        tour: ctx.input.tour.toUpperCase(),
        fetchedAt: new Date().toISOString(),
        liveMatches,
        upcomingMatches: scheduledMatches,
        totalEvents: data.events?.length || 0
      }
    };
  },
});

// === PAID ENDPOINT 2 ($0.002): Tournament Details ===
addEntrypoint({
  key: 'tournament',
  description: 'Get detailed tournament information including all matches and schedule',
  input: z.object({
    tour: z.enum(['atp', 'wta']).optional().default('atp'),
    tournamentId: z.number().optional().describe('ESPN tournament ID (default: current major)')
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const data = await fetchESPN(`/${ctx.input.tour}/scoreboard`);
    
    // Get first event or specific tournament
    const event = ctx.input.tournamentId 
      ? data.events?.find((e: any) => e.id === ctx.input.tournamentId.toString())
      : data.events?.[0];
    
    if (!event) {
      return { output: { error: 'Tournament not found', availableEvents: data.events?.map((e: any) => ({ id: e.id, name: e.name })) } };
    }

    const allMatches = event.groupings?.flatMap((group: any) =>
      group.competitions?.map(formatMatch) || []
    ) || [];

    return {
      output: {
        tournament: {
          id: event.id,
          name: event.name,
          shortName: event.shortName,
          venue: event.venue?.displayName,
          dates: {
            start: event.calendar?.startDate,
            end: event.calendar?.endDate
          },
          previousWinners: event.previousWinners?.map((w: any) => w.displayName)
        },
        matches: allMatches,
        matchCount: allMatches.length,
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 3 ($0.002): Player Search ===
addEntrypoint({
  key: 'player-search',
  description: 'Search for tennis players by name',
  input: z.object({
    query: z.string().min(2).describe('Player name to search')
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    // Search in recent matches from both tours
    const [atp, wta] = await Promise.all([
      fetchESPN('/atp/scoreboard'),
      fetchESPN('/wta/scoreboard')
    ]);

    const searchLower = ctx.input.query.toLowerCase();
    const players: any[] = [];
    const seen = new Set<string>();

    const extractPlayers = (events: any[]) => {
      events?.forEach((event: any) => {
        event.groupings?.forEach((group: any) => {
          group.competitions?.forEach((comp: any) => {
            comp.competitors?.forEach((c: any) => {
              const athlete = c.athlete;
              if (athlete?.displayName?.toLowerCase().includes(searchLower)) {
                if (!seen.has(athlete.guid || athlete.displayName)) {
                  seen.add(athlete.guid || athlete.displayName);
                  players.push({
                    id: c.id,
                    guid: athlete.guid,
                    name: athlete.displayName,
                    shortName: athlete.shortName,
                    country: athlete.flag?.alt,
                    profileUrl: athlete.links?.[0]?.href,
                    rank: c.curatedRank?.current
                  });
                }
              }
            });
          });
        });
      });
    };

    extractPlayers(atp.events);
    extractPlayers(wta.events);

    return {
      output: {
        query: ctx.input.query,
        results: players.slice(0, 20),
        resultCount: players.length,
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 4 ($0.003): Match Results by Date ===
addEntrypoint({
  key: 'results',
  description: 'Get completed match results from ATP and WTA tours',
  input: z.object({
    tour: z.enum(['atp', 'wta', 'both']).optional().default('both'),
    limit: z.number().optional().default(20)
  }),
  price: { amount: 3000 },
  handler: async (ctx) => {
    const tours = ctx.input.tour === 'both' ? ['atp', 'wta'] : [ctx.input.tour];
    
    const results = await Promise.all(
      tours.map(async (tour) => {
        const data = await fetchESPN(`/${tour}/scoreboard`);
        const completedMatches = data.events?.flatMap((event: any) =>
          event.groupings?.flatMap((group: any) =>
            group.competitions?.filter((comp: any) => 
              comp.status?.type?.completed === true
            ).map((comp: any) => ({
              ...formatMatch(comp),
              tournament: event.name,
              tour: tour.toUpperCase()
            }))
          ) || []
        ) || [];
        return completedMatches;
      })
    );

    const allResults = results.flat().slice(0, ctx.input.limit);

    return {
      output: {
        results: allResults,
        resultCount: allResults.length,
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 5 ($0.005): Full Tour Report ===
addEntrypoint({
  key: 'full-report',
  description: 'Comprehensive report with live matches, results, and tournament info for both tours',
  input: z.object({}),
  price: { amount: 5000 },
  handler: async (ctx) => {
    const [atp, wta] = await Promise.all([
      fetchESPN('/atp/scoreboard'),
      fetchESPN('/wta/scoreboard')
    ]);

    const processData = (data: any, tourName: string) => {
      const events = data.events || [];
      return {
        tour: tourName,
        activeTournaments: events.map((e: any) => ({
          id: e.id,
          name: e.name,
          venue: e.venue?.displayName,
          status: e.status?.type?.description
        })),
        liveMatches: events.flatMap((e: any) =>
          e.groupings?.flatMap((g: any) =>
            g.competitions?.filter((c: any) => c.status?.type?.state === 'in').map(formatMatch)
          ) || []
        ),
        completedToday: events.flatMap((e: any) =>
          e.groupings?.flatMap((g: any) =>
            g.competitions?.filter((c: any) => 
              c.status?.type?.completed && c.recent
            ).map(formatMatch)
          ) || []
        ).slice(0, 10),
        upcomingToday: events.flatMap((e: any) =>
          e.groupings?.flatMap((g: any) =>
            g.competitions?.filter((c: any) => c.status?.type?.state === 'pre').map(formatMatch)
          ) || []
        ).slice(0, 10)
      };
    };

    return {
      output: {
        generatedAt: new Date().toISOString(),
        dataSource: 'ESPN Tennis API (live)',
        atp: processData(atp, 'ATP'),
        wta: processData(wta, 'WTA'),
        summary: {
          atpTournaments: atp.events?.length || 0,
          wtaTournaments: wta.events?.length || 0
        }
      }
    };
  },
});

// === ANALYTICS ENDPOINTS ===
addEntrypoint({
  key: 'analytics',
  description: 'Payment analytics summary',
  input: z.object({
    windowMs: z.number().optional()
  }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { error: 'Analytics not available', payments: [] } };
    }
    const summary = await getSummary(tracker, ctx.input.windowMs);
    return {
      output: {
        ...summary,
        outgoingTotal: summary.outgoingTotal.toString(),
        incomingTotal: summary.incomingTotal.toString(),
        netTotal: summary.netTotal.toString(),
      }
    };
  },
});

addEntrypoint({
  key: 'analytics-transactions',
  description: 'Recent payment transactions',
  input: z.object({
    windowMs: z.number().optional(),
    limit: z.number().optional().default(50)
  }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) return { output: { transactions: [] } };
    const txs = await getAllTransactions(tracker, ctx.input.windowMs);
    return { output: { transactions: txs.slice(0, ctx.input.limit) } };
  },
});

// Serve icon
app.get('/icon.png', async (c) => {
  try {
    const icon = readFileSync('./icon.png');
    return new Response(icon, { headers: { 'Content-Type': 'image/png' } });
  } catch {
    return c.json({ error: 'Icon not found' }, 404);
  }
});

// ERC-8004 registration endpoint
app.get('/.well-known/erc8004.json', (c) => {
  const baseUrl = process.env.PUBLIC_URL || 'https://tennis-live-agent-production.up.railway.app';
  return c.json({
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "tennis-live-agent",
    description: "Live tennis scores, player stats, and tournament data from ATP/WTA tours. Real-time match updates, rankings, and comprehensive tournament coverage. Pricing: overview (free), live-scores ($0.001), tournament ($0.002), player-search ($0.002), results ($0.003), full-report ($0.005).",
    image: `${baseUrl}/icon.png`,
    services: [
      { name: "web", endpoint: baseUrl },
      { name: "A2A", endpoint: `${baseUrl}/.well-known/agent.json`, version: "0.3.0" }
    ],
    x402Support: true,
    active: true,
    registrations: [],
    supportedTrust: ["reputation"]
  });
});

const port = Number(process.env.PORT ?? 3000);
console.log(`🎾 Tennis Live Agent running on port ${port}`);

export default { port, fetch: app.fetch };
