const list = new Intl.ListFormat("en-GB", { type: "conjunction" });
const NAMED = 3;

/** "qwen3-coder has no price", "a, b, c and 2 more have no price". */
export function noPrice(models: readonly string[]): string {
  const more = models.length - NAMED;
  return `${list.format(more > 0 ? [...models.slice(0, NAMED), `${more} more`] : models)} ${models.length === 1 ? "has" : "have"} no price`;
}

/**
 * What a limit in dollars does with models that have no price, said where the limit is set
 * (gustwork#398, docs/access-and-budgets.md): a budget that only alerts, one that blocks new work,
 * a provider's that blocks, or the cap on each run. Null without such models.
 */
export function unpricedNote(models: readonly string[], limit: "alerts" | "blocks" | "provider" | "cap"): string | null {
  if (!models.length) return null;
  const [it, cost, price] = models.length === 1 ? ["it", "it costs", "its price is"] : ["them", "they cost", "their prices are"];
  const until = `until ${price} set under Models > Routing.`;
  switch (limit) {
    case "alerts":
      return `${noPrice(models)}, so this budget doesn't count what ${cost} ${until}`;
    case "blocks":
      return `${noPrice(models)}, so this budget can't count or stop ${it}. New work on ${it} is refused ${until}`;
    case "provider":
      return `${noPrice(models)}, so this budget can't count or stop ${it}. Calls to ${it} go to the provider's fallback models, or are refused if it has none, ${until}`;
    case "cap":
      return `${noPrice(models)}, so a cap in dollars can't count or stop ${it}. New work on ${it} is refused while a cap applies, ${until}`;
  }
}
