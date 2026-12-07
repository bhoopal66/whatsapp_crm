// How an agent_review_candidates RPC error is answered, for the routes
// that call it (candidates, analyse). The two refusals the function
// raises on purpose keep their wording and status; anything else (a
// statement timeout, a missing function) is a transient failure and
// never sends the database's own text to the browser.

export function candidatesErrorResponse(message: string | undefined): {
  status: number;
  body: { error: string; code?: string };
} {
  if (message === 'not_team_leader')
    return {
      status: 403,
      body: {
        error: 'Only the agent’s team leader picks conversations.',
        code: 'not_team_leader',
      },
    };
  if (message === 'not_new_agent')
    return {
      status: 409,
      body: {
        error: 'This agent is past their first 30 days.',
        code: 'not_new_agent',
      },
    };
  return {
    status: 503,
    body: { error: 'The conversations could not be loaded.' },
  };
}
