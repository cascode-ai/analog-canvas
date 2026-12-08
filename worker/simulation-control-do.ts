const DEFAULT_RETIRED_MESSAGE =
  "Hosted simulation has been retired. SKY130, IHP SG13G2 and generic SPICE simulations run directly in your browser, and other PDKs can be exported for local simulation.";

/** Shared 410 response for retired hosted simulation endpoints and DO stubs. */
export function hostedSimulationRetiredResponse(
  message: string = DEFAULT_RETIRED_MESSAGE,
): Response {
  return Response.json(
    {
      error: "hosted-simulation-retired",
      message,
    },
    { status: 410, headers: { "cache-control": "no-store" } },
  );
}

/**
 * Dormant Durable Object stub retained after hosted simulation retirement so
 * existing SQLite Durable Object storage stays intact without a destructive
 * one-way class-deletion migration.
 */
export class SimulationControlDO {
  async fetch(): Promise<Response> {
    return hostedSimulationRetiredResponse();
  }

  async alarm(): Promise<void> {
    // Drain any previously scheduled alarm without rescheduling.
  }
}
